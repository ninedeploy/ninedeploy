# AI MCP Server, CLI & TypeScript SDK

NineDeploy is API-first. You can manage and automate your infrastructure via the official **Model Context Protocol (MCP)** server, interactive CLI, or typed TypeScript SDK.

---

## 🤖 1. Model Context Protocol (MCP) for AI Assistants

NineDeploy includes an official stdio MCP server for AI agents (Claude Desktop, Cursor, Antigravity, Cline): hand-written tools plus, since 0.15, read-only tools generated from the OpenAPI document (see below).

### Adding to Claude Desktop / Cursor Config:
```json
{
  "mcpServers": {
    "ninedeploy": {
      "command": "npx",
      "args": ["-y", "@ninedeploy/mcp"],
      "env": {
        "NINEDEPLOY_URL": "https://your-ninedeploy-server.com",
        "NINEDEPLOY_TOKEN": "nd_tok_xxxxxxxxxxxx",
        "NINEDEPLOY_MCP_READONLY": "1"
      }
    }
  }
}
```

`NINEDEPLOY_MCP_READONLY=1` is recommended for inspection-only agents. It uses
a fail-closed allowlist that omits mutations and secret-bearing configuration,
container inspection, compose, and file tools. Omit it only when the agent is
explicitly trusted to operate the instance. HTTP API role checks still apply to
every MCP call through the configured token.

### Remote MCP over HTTP (R4)

The panel can serve the same tools itself, over MCP's Streamable HTTP transport, so a client connects to a URL instead of running `@ninedeploy/mcp` locally. It is off by default. An operator turns it on under **Settings → Security → Remote MCP**, or with `PUT /v1/mcp/policy` and `{ "enabled": true }` (SDK: `mcpRemote.setPolicy`).

```bash
claude mcp add --transport http ninedeploy https://your-ninedeploy-server.com/v1/mcp \
  --header "Authorization: Bearer nd_tok_xxxxxxxxxxxx"
```

**How a request is authorized**
- The client sends an API token (or a session access token) as `Authorization: Bearer`. Without a valid one the endpoint answers 401 with a `WWW-Authenticate: Bearer` challenge.
- The tool list is filtered by the token's scopes, as with stdio. A read-only or resource-scoped token is accepted on the endpoint itself: what it may do is decided per tool call.
- Each tool call runs as an in-process request to the API with that same token. The route's own role check, the token's scopes, two-factor policy and the caller's IP address apply exactly as on a direct API call.
- A revoked, deleted or expired token fails on its next request. Nothing about the caller is cached between requests.

**Transport**
- Stateless: no session id is handed out, each `POST` gets its own server instance, and responses are JSON, not an event stream. `GET` and `DELETE` answer 405.
- A request with an `Origin` header from another origin is refused. MCP clients send none; browsers always do. Against DNS rebinding, where the origins agree, the protection is the Bearer token, which a browser never sends on its own.
- **Read-only tools only** in the same card narrows every caller to the `NINEDEPLOY_MCP_READONLY=1` allowlist, whatever their token allows.

**OAuth (for clients that sign in instead of sending a header)**

A client that knows only the URL gets a 401 whose `WWW-Authenticate` names `resource_metadata`, and follows the MCP authorization spec from there. All of this answers only while remote MCP is on:
- Discovery: `/.well-known/oauth-protected-resource/v1/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414). The issuer and resource follow the address the client used.
- Registration: `POST /v1/oauth/register` (RFC 7591), anonymous as the spec expects. Public clients only, with `https` redirect addresses or `http` on localhost. At most 500 clients are kept: when full, the oldest one that never completed a sign-in makes room, then the one unused longest among those whose grants have all ended. Never-used clients are removed after a day, and clients without a live grant 30 days after their last use. A client that holds a live refresh token is never removed.
- Consent: the client opens the dashboard page `/oauth/authorize`. The signed-in user sees the name the client gave itself and the host it will return to, and chooses **read only** or **full** (everything the user can do). Only an interactive session can approve; an API token cannot. The page refuses to show its buttons inside a frame, and is served with `X-Frame-Options: DENY` (clickjacking).
- Tokens: `POST /v1/oauth/token` with the authorization code and PKCE (S256 only), bound to the client, its redirect address and the `/v1/mcp` resource. The access token lasts an hour. The refresh token lasts 30 days and is rotated on every use. Presenting a refresh token that was already used ends the whole grant (OAuth 2.1 reuse detection): either a copy of it was stolen, or the client lost the answer to its last refresh, and it must sign in again. A user can have at most 10 approvals waiting to be exchanged at a time.
- Revocation: `POST /v1/oauth/revoke` (RFC 7009). The grant also appears as an API token named `MCP: <client>` under **Settings → Security → API tokens**; deleting it there disconnects the client, refresh token included.
- An access token from this flow (it starts with `ndmcp_`) works only on `/v1/mcp`. The REST API, WebSockets and tunnels refuse it.

Checked with the official client's own OAuth flow (`@modelcontextprotocol/sdk` 1.32.1 with an `authProvider`). The steps:
- It read the metadata named in the 401 and registered itself.
- After consent it exchanged the code with PKCE.
- It listed 63 tools and called `list_services`.

No migration is needed. The policy is the settings row `mcp_http`, registered clients are `oauth_client:*` rows and refresh tokens are `oauth_refresh:*` rows; the hourly sweep removes expired ones. Authorization codes live in memory for a minute, so a panel restart in the middle of a sign-in means signing in again.

Checked with the official MCP client (`@modelcontextprotocol/sdk` 1.32.1) over real HTTP: it initialized, listed 63 tools, called `list_services`, and was refused with 401 once its token was deleted.

### Available MCP Tools (Sample):
- `list_services`, `get_service`, `deploy_service`, `rollback_deploy`, `service_logs`
- `list_databases`, `list_domains`, `list_projects`, `list_workspaces`
- `list_container_files`, `inspect_container`, `get_container_compose`
- `list_plugins`, `install_plugin`, `enable_plugin`, `disable_plugin`
- `system_stats`, `topology`, `health`, `system_autoprune`
- `list_github_installations` (0.13, read-only): registered GitHub Apps and their installations — metadata only, never a key or secret
- `get_database_public_access` (0.14, read-only, `read/databases`, admin on the database): whether the database's public TCP sidecar is configured and running, its host port, IP allow-list, TLS mode and the host clients connect to — never a credential
- `list_database_imports` (0.14, read-only, `read/databases`, admin on the database): the last 50 dump imports with status, source (upload or S3 object), detected format, upload progress, the pre-import safety backup id and any error

Both 0.14 tools take `{ "databaseId": <id> }` and stay available with
`NINEDEPLOY_MCP_READONLY=1`. Turning public access on, uploading a dump and the
proxy and secret-manager settings have no MCP write tools; use the CLI, the SDK
or the panel.

### Tools generated from the OpenAPI document (0.15)

The server describes every route in an OpenAPI 3.1 document (section 4). Routes
whose spec entry opts in become read-only MCP tools, generated into
`packages/mcp/src/generated/specTools.ts` by
`apps/server/scripts/generateMcpSpecTools.ts` (a drift test fails when the
checked-in file differs from a fresh run). Each one is a plain `GET` through
`client.api.get`; the generator refuses non-GET, sensitive and WebSocket routes,
so there is no generated write tool and no "call any endpoint" tool. At 0.19.0
this table had 22 tools; `get_workspace_limits` (workspace limits, N17)
made it 23, `get_workspace_usage` (a workspace's usage, N17) 24 and
`get_workspace_default_limits` (the limits new workspaces start with, N17)
25, so with the 43 hand-written ones the server lists 68 (`log_drain_queue`, a drain's delivery queue — N15 — is the latest hand-written one).

| Tool | Route | Who |
|---|---|---|
| `list_environments`, `list_labels` | `GET /v1/environments`, `GET /v1/labels` | any member, coarse token only |
| `get_database`, `get_backup_policy`, `list_backups` | `GET /v1/databases/:id…` | seat on the database (`read/databases`) |
| `list_jobs` | `GET /v1/services/:id/jobs` | seat on the service (`read/services`) |
| `traffic_summary` | `GET /v1/services/:id/traffic` | seat on the service (`read/services`) |
| `list_servers`, `list_volumes`, `list_networks`, `list_monitors`, `certificate_inventory`, `doctor_report`, `instance_traffic_summary` | operator routes | operator, coarse token only |
| `list_ci_jobs` | `GET /v1/services/:id/ci/jobs` | seat on the service (`read/services`). Status, ref, commit, attempts and timing; no logs or variable values |
| `list_terminal_sessions` | `GET /v1/terminals` | operator, coarse token only. Session metadata only (no transcript exists), but it **includes each session's client IP** |
| `list_access_grants` | `GET /v1/workspaces/:wid/access-grants` | workspace admin or operator, coarse token only |
| `my_access` | `GET /v1/access/me` | the caller (their own grants and guest workspaces), coarse token only |
| `get_workspace_limits` | `GET /v1/workspaces/:id/limits` | any seat in the workspace or an operator, coarse token only: the limits (services, databases, deploys at once, CPU, memory and backup storage budgets), what the workspace holds against each, and how many of its Docker services declare no limit. Setting them has no MCP tool — the panel or `ninedeploy workspaces limits <id> --services <n> --cpu <cores> --memory <mb> --backup-storage <mb>` |
| `get_workspace_default_limits` | `GET /v1/workspaces/default-limits` | anyone signed in, coarse token only: the limits every new workspace starts with (0 = none), and `requireWorkspace` — on, a caller who is not an operator makes no resource outside every workspace (a service has to be in a workspace, a database in a project). Setting them has no MCP tool — the panel or `ninedeploy workspaces default-limits --services <n> --require-workspace` |
| `get_workspace_usage` | `GET /v1/workspaces/:id/usage?days=N` | any seat in the workspace or an operator, coarse token only: what the workspace's services used in the window (CPU core-hours, memory and disk GB-hours, egress, requests, deploys started) and the total. `cost` and `currency` are filled for an operator only. The CSV is not an MCP tool — the panel's **Export CSV** or `ninedeploy workspaces usage <id> --csv` |
| `get_service_placement`, `list_image_transfers`, `get_service_swarm` | `GET /v1/services/:id/placement`, `…/image-transfers`, `…/swarm` | seat on the service (`read/services`) |
| `get_swarm_status` | `GET /v1/swarm` | operator, coarse token only. Never a join token |

All of them stay available with `NINEDEPLOY_MCP_READONLY=1`. `search_api`
(hand-written, coarse token) searches the OpenAPI document by free text and
returns each matching operation's method, path, summary, minimum caller and
API-token scope. It lists operations; it never calls them.

Terminals, access grants and the traffic settings have no MCP tools: opening a
shell, granting access and recreating Traefik stay with the panel, the CLI and
the SDK. The same goes for changing a workspace's limits (an agent reads them with `get_workspace_limits` and cannot raise one). The same goes for every multi-node change (placement, server roles,
Swarm init/join/leave, node volumes): the MCP server only reads them.

---

## 💻 2. NineDeploy Interactive CLI (`ninedeploy`)

The complete reference, generated from the CLI's own help output, is the [CLI command reference](CLI_REFERENCE.md): 66 commands and 250 subcommands at 0.20.0, each with its arguments and options. The commands below are the common ones, grouped by task.

```bash
# Global installation
npm install -g ninedeploy

# 1-Click setup & auto-start local Docker server
ninedeploy init

# Local Docker server management
ninedeploy server start
ninedeploy server status
ninedeploy server stop
ninedeploy server logs

# System health & diagnostics
ninedeploy doctor
ninedeploy system dashboard

# List, create and deploy services
ninedeploy services list
ninedeploy services create
ninedeploy services deploy <service-id>
ninedeploy services logs <service-id>                 # the newest 50 lines; --tail 1000, --grep error (0.16.3); --deployment <id> reads the lines kept of a past deployment (N15)

# Deployment history
ninedeploy deploys list <service-id>
ninedeploy deploys watch <service-id> <deploy-id>     # stream the build log; exits 1 if the deploy failed or was cancelled (0.15.8)
ninedeploy deploys cancel <service-id> <deploy-id>    # queued or in-flight
ninedeploy deploys rollback <service-id> <deploy-id>  # re-deploy that exact commit/digest
ninedeploy deploys rm <service-id> <deploy-id>        # drop it from history, with its log

# Databases and Templates
ninedeploy databases list
ninedeploy templates list

# Git credentials and GitHub Apps (0.13) — see docs/GITHUB_APP.md
ninedeploy sources add gitea-home --base-url https://git.example.com
ninedeploy github-app list                                  # one-click setup runs in the panel
ninedeploy github-app add-manual --name ghes --app-id 12 --key-file app.pem \
  --web-base-url https://github.example.com --api-base-url https://github.example.com/api/v3
ninedeploy github-app sync <app-id>
ninedeploy services github <service-id> --migrate <gh-app-source-id>
ninedeploy services github <service-id> --status on --pr-comment on
ninedeploy services github <service-id> --finalize          # or --unlink to revert

# Secrets
ninedeploy system rotate-keys      # re-encrypt onto the newest master-key version

# Public database access (0.14, operator) — exposes the ROOT credentials; create a limited user
ninedeploy databases public-access <db-id>                       # show status, port, allow-list, endpoint
ninedeploy databases public-access <db-id> --enable --port 15432 --allow 203.0.113.0/24 198.51.100.7
ninedeploy databases public-access <db-id> --enable --allow 203.0.113.0/24   # unset flags keep their value
ninedeploy databases public-access <db-id> --enable --tls terminate --tls-host db.example.com  # not mysql/mariadb
ninedeploy databases public-access <db-id> --disable

# Database tunnel (G5.8, database admin) — a database (panel host or node) on a local port, no public access needed
ninedeploy tunnel db <db-id> [--port 15432] [--bind 127.0.0.1]
# Service tunnel (G5.8, service admin) — a container port of a docker service (panel host or node), past its domains
ninedeploy tunnel service <svc-id> [--target 9229] [--replica 2] [--port 9229] [--bind 127.0.0.1]

# Dump import (0.14) — chunked, resumable upload; a pre-import backup is taken first
ninedeploy databases import <db-id> --file dump.sql.gz                       # waits for the result
ninedeploy databases import <db-id> --file app.dump --clean --no-single-transaction
ninedeploy databases import <db-id> --file dump.rdb --confirm-replace        # redis/valkey/keydb/dragonfly replace everything
ninedeploy databases import <db-id> --file dump.sql.gz --resume <import-id>  # continue an interrupted upload
ninedeploy databases import <db-id> --from-s3 <destination-id> --key backups/app.dump   # operator
ninedeploy databases imports <db-id> [--watch]
#   other flags: --drop (mongo), --no-safety-backup (operator, or a database created < 10 min ago), --no-wait

# Traefik custom dynamic config and uploaded certificates (0.14, operator)
ninedeploy proxy config get
ninedeploy proxy config validate --file custom.yml
ninedeploy proxy config set --file custom.yml        # prints the refusal's errors/warnings and exits 1
ninedeploy proxy config clear [-y]
ninedeploy certificates custom list
ninedeploy certificates custom upload --name wildcard --cert chain.pem --key key.pem
ninedeploy certificates custom replace <cert-id> --cert chain.pem --key key.pem [--name <n>]
ninedeploy certificates custom delete <cert-id> [-y]

# Secret managers (0.14, operator): ${{vault:path#field}}, ${{aws:secret-id}}, ${{aws:secret-id#jsonKey}}
ninedeploy secrets providers list
NINEDEPLOY_VAULT_TOKEN=… ninedeploy secrets providers set-vault --address https://vault.example.com --auth token
ninedeploy secrets providers set-vault --address https://vault.example.com --auth approle \
  --role-id-file role-id --secret-id-file secret-id [--namespace team-a] [--mount secret] [--approle-mount approle]
NINEDEPLOY_AWS_SECRET_ACCESS_KEY=… ninedeploy secrets providers set-aws --region eu-west-1 \
  --access-key-id AKIA… [--role-arn arn:aws:iam::123456789012:role/nd] [--external-id x] [--endpoint https://…]
ninedeploy secrets providers test vault --probe-path app/prod
ninedeploy secrets providers test aws --probe-secret-id prod/db
ninedeploy secrets providers delete aws [-y]
```

Secrets never travel on the command line: the Vault token, role id and secret
id, and the AWS secret access key and session token, are read from
`--*-file` paths or the `NINEDEPLOY_VAULT_TOKEN`, `NINEDEPLOY_VAULT_ROLE_ID`,
`NINEDEPLOY_VAULT_SECRET_ID`, `NINEDEPLOY_AWS_ACCESS_KEY_ID`,
`NINEDEPLOY_AWS_SECRET_ACCESS_KEY` and `NINEDEPLOY_AWS_SESSION_TOKEN`
environment variables. On an update, omitted credentials keep the stored
values. `databases import` uploads in 8 MiB chunks because Traefik's 60-second
read timeout would cut off a single multi-GB request; it prints the import id
first, so an interrupted upload continues with `--resume <import-id>`.

```bash
# Terminals (0.15, operator): history, termination and interactive shells
ninedeploy terminals list [--status active] [--target host] [--limit 50] [--before <id>]
ninedeploy terminals show <session-id>
ninedeploy terminals kill <session-id> [-y]
ninedeploy terminal service <service-id> [--replica 2] [--node <server-id>]
ninedeploy terminal db <database-id> [--client]      # --client: psql / mysql / redis-cli with the stored credentials
ninedeploy terminal container <container-name>
ninedeploy terminal host [server-id]                 # off by default; prompts for your password

# Traffic analytics (0.15, opt-in)
ninedeploy traffic settings                          # show
ninedeploy traffic settings --enable [-y]            # recreates Traefik once (about 1–2 s of refused connections)
ninedeploy traffic settings --disable [-y] [--retention 30]
ninedeploy traffic summary [--range 1h|24h|7d|30d] [--top 10]   # operator
ninedeploy traffic service <service-id> [--range 7d]

# Project and environment access grants (0.15, raise-only)
ninedeploy access grants list --workspace <id> [--user <id>] [--project <id>] [--environment <id>]
ninedeploy access grants add --workspace <id> --email dev@example.com --project <id> [--environment <id>] --role member
ninedeploy access grants update <grant-id> --workspace <id> --role viewer
ninedeploy access grants update <grant-id> --workspace <id> --suspend    # stays listed, stops counting; --reinstate undoes it
ninedeploy access grants remove <grant-id> --workspace <id> [-y]
ninedeploy access me

# Remote nodes (multi-node, operator): roles, build placement, node volumes and databases
ninedeploy servers list                              # agent version, build role, hosted databases, Swarm membership
ninedeploy servers roles <server-id> --build-server on|off [--build-concurrency 1-8]
ninedeploy services placement <service-id>           # show (any seat on the service)
ninedeploy services placement <service-id> [--build-on target|panel|server] [--build-server <id>|none] \
  [--push-registry <source-id>|none --push-repo team/app] [--orchestrator container|swarm]
ninedeploy services transfers <service-id> [--limit 20]   # image transfers, newest first
ninedeploy volumes list|rm <name> --server <server-id>
ninedeploy volumes create nd-svc-web-data [--server <server-id>]
ninedeploy databases create --server <server-id>     # the node is fixed for the database's life
ninedeploy sources allow-on-nodes <source-id> on|off # on prompts for your password
ninedeploy sources pin-host-keys <source-id> on|off   # 0.15.8: pin the git host's SSH keys; off asks for your password
ninedeploy sources reset-host-keys <source-id>        # forget the pinned keys (password)
ninedeploy sources host-keys <source-id>              # the pinned fingerprints

# Swarm (operator, opt-in per service)
ninedeploy swarm status
ninedeploy swarm init --advertise-addr <ip>          # prompts for your password
ninedeploy swarm enable                              # prompts for your password; `disable` does not
ninedeploy swarm join <server-id>                    # the node's agent needs NINEDEPLOY_AGENT_SWARM_MANAGER set
ninedeploy swarm leave <server-id> [-y]              # drains first (up to 5 minutes)
ninedeploy services swarm <service-id>               # the service's Swarm tasks

# Uptime monitors and public status pages (0.16.8; managing them is operator only)
ninedeploy monitors list [--service <id|slug>] [--json]    # status, name, target, 24h, 30d, last ms, last checked
ninedeploy monitors add <name> <url|host:port> [--tcp] [--service <id|slug>] [--interval 60] [--timeout 10] \
  [--failures 2] [--expect 200-399] [--keyword <text>] [--head] [--no-follow-redirects] [--insecure] [--disabled]
ninedeploy monitors show <id> [--json]                     # details and the last 10 checks
ninedeploy monitors check <id>                             # run a check now (state and alerts follow it)
ninedeploy monitors pause|resume <id>
ninedeploy monitors rm <id> [-y]
ninedeploy status-pages list [--json]                      # with the public URL (panel URL + /status/<slug>)
ninedeploy status-pages add <slug> <title> [--monitor <id>...] [--publish]
ninedeploy status-pages publish|unpublish <id>
ninedeploy status-pages notice <id> <text> | --clear
ninedeploy status-pages rm <id> [-y]
```

`monitors add` checks HTTP unless `--tcp` is given or the target has no scheme
and reads as `host:port`; the input is validated with the same schema as the
API before anything is sent.

```bash
# Canary releases (0.16.9 on the panel host; 0.18.2 on a node). <service> is an id, slug or name.
ninedeploy canary show <service> [--json]                 # configuration, and the running canary: step i/n, share, time left,
                                                          # requests / 5xx % / p95 for the new and the previous release
ninedeploy canary set <service> [--steps 10,50] [--step-seconds 120] [--max-error-rate 5] \
  [--max-p95 <ms>|off] [--min-requests 20] [--json]
ninedeploy canary off <service>                           # sends { canary: null }
ninedeploy canary promote <service> [--deployment <id>]   # default: the deployment the canary runs for
ninedeploy deploys cancel <service-id> <deploy-id>        # stops a canary: all traffic goes back to the previous release
```

`canary set` keeps the current value of each option you do not give. On a
service with no canary yet, it sends only what you gave, with steps `10,50`
when `--steps` is missing, and the server fills in the rest. The values are
checked with the API's schema before anything is sent. `canary show` says when
traffic analytics is off: the steps are then judged on the healthcheck only.

```bash
# Autoscaling (0.16.10 on the panel host; 0.18.15 on a node). <service> is an id, slug or name.
ninedeploy autoscale show <service> [--json]              # bounds, metric and target (% for cpu/memory, req/s for rps),
                                                          # containers serving, last value, desired count, why it holds, last change
ninedeploy autoscale set <service> [--min 1] [--max N] [--metric cpu|memory|rps] [--target X] \
  [--up-seconds 60] [--down-seconds 300] [--json]
ninedeploy autoscale off <service>                        # sends { autoscale: null }
```

`autoscale set` keeps the current value of each option you do not give. On a
service with autoscaling off, `--max` and `--target` are required (they have no
default) and the server fills in the rest. The values are checked with the
API's schema before anything is sent, and an error names the flag. Turning it
on applies fully at the next deploy, which creates the spare containers; until
then it can only scale down. `--json` on `show` prints `{ config, status }`.

```bash
# Scale to zero (0.16.11 on the panel host; 0.18.17 on a node). <service> is an id, slug or name.
ninedeploy sleep show <service> [--json]                  # the setting, and whether it is asleep now (since when)
ninedeploy sleep set <service> <minutes>                  # sends { sleepAfterMinutes: <5-1440> }
ninedeploy sleep off <service>                            # sends { sleepAfterMinutes: null }
ninedeploy sleep now <service>                            # POST /v1/services/:id/sleep, works without a setting
ninedeploy sleep wake <service>                           # POST /v1/services/:id/wake, waits for the healthcheck
```

`sleep set` checks the minutes (a whole number from 5 to 1440) before anything
is sent. A service sleeps only with traffic analytics on (**Traefik → Traffic**),
because requests are counted from the traffic log, and with at least one routed
domain, because a request through a domain is what wakes it. `sleep now` and
`sleep wake` print the server's refusal as it is: `cannot_sleep` (the message
says why: not a docker service, on a node or Swarm, not running, no routed
domain, asleep already), `sleep_failed`, `not_asleep`, `wake_failed`.
`services start` and `services restart` wake a sleeping service too; `services
stop` ends the sleep. `--json` on `show` prints `{ sleepAfterMinutes, asleepAt }`.

```bash
# A database copy per PR preview (0.16.12). <service> is an id, slug or name.
ninedeploy previews show <service> [--json]               # previews on/off, auto-destroy, database copies, domain pattern, max active
ninedeploy previews database-copies <service> <on|off>    # sends { previewDatabaseCopy: true|false } (PATCH /v1/services/:id, member)
```

With database copies on, each PR preview gets its own copy of the attached
PostgreSQL, Redis-family (Redis, Valkey, KeyDB, Dragonfly), MySQL, MariaDB and
MongoDB databases, on the panel host or on a node, made on the preview's first
deploy (from the parent database's latest backup; for MySQL and MariaDB from a
dump of the application database taken at that moment), and named
`<database> · PR #<n>`. A MongoDB copy comes without the server's accounts: it
is restored with the server's own databases left out, and keeps its own
credentials. The copies are removed with the preview. The copy is always made
on the panel host; for a database on a node its agent streams the dump, and a
MySQL or MariaDB database there needs its agent 0.22.0 or newer.
`database-copies`
checks the value (on/off, true/false, yes/no) before anything is sent.
`--json` on `show` prints `{ previewDeploymentsEnabled, previewAutoDestroyOnClose,
previewDatabaseCopy, previewDomainPattern, previewMaxActive }`. See
[DEPLOYMENTS.md](./DEPLOYMENTS.md#a-database-copy-per-preview-01612).

`swarm join` answers `node_swarm_not_enabled` until the node's owner sets
`NINEDEPLOY_AGENT_SWARM_MANAGER=<panel advertise address>:2377` in the agent's
environment and restarts it; the CLI prints that hint. Every node feature
answers `node_agent_outdated` (422) while the node runs an older agent.

`ninedeploy terminal` (alias `shell`) needs a TTY: it puts the local terminal
in raw mode, forwards window resizes, and exits with the shell's exit code (1
when the session ends any other way, with the reason printed: idle timeout,
maximum length, terminated by an operator, too many terminals). A host shell
asks for your password with a hidden prompt for every session; it is never read
from the command line. Accounts that sign in only through SSO leave it empty
within 10 minutes of `ninedeploy login`. API tokens cannot open host shells.

`deploys rm` refuses an in-flight deployment (cancel it first) and the one
currently serving traffic — that row carries the image digest a rollback
re-deploys. Finished deployments age out on their own after 30 days, together
with their build logs.

---

## 📦 3. TypeScript SDK (`@ninedeploy/sdk`)

```typescript
import { createClient } from '@ninedeploy/sdk';

const client = createClient({
  baseUrl: 'https://your-ninedeploy-instance.com',
  // The client takes a token PROVIDER, not a static `token` option.
  getToken: () => 'nd_tok_xxxxxxxxxxxx',
});

// List all services in a workspace
const services = await client.services.list();
console.log(`Found ${services.length} active services`);

// Trigger deployment
const deploy = await client.deploys.trigger(serviceId);
console.log(`Deployment ${deploy.deploymentId} started`);

// 0.13: GitHub Apps and a service's App link
const apps = await client.githubApps.list();
await client.githubApps.syncInstallations(apps[0].id);
await client.services.github.link(serviceId, { sourceId: 7, repoId: 123456 });
await client.services.github.feedback(serviceId, { reportStatus: true });

// 0.14: public database access (operator), dump import, proxy and secret managers
await client.databases.publicAccess.set(dbId, {
  enabled: true, port: 15432, ipAllowlist: ['203.0.113.0/24'], tlsMode: 'none',
});
const { publicConnectionString } = await client.databases.credentials(dbId);

// Chunked, resumable upload at the server's chunkSize (8 MiB), then start and poll.
// `data` is a Uint8Array, an AsyncIterable<Uint8Array>, or a factory
// `(offset) => AsyncIterable<Uint8Array>` that seeks for resume.
const done = await client.databases.importFile(dbId, (offset) => createReadStream('dump.sql.gz', { start: offset }), {
  sizeBytes: (await stat('dump.sql.gz')).size,
  filename: 'dump.sql.gz',
  options: { singleTransaction: true },
  onCreated: (row) => console.log(`import ${row.id}`),    // keep the id: { resumeImportId } continues it
  onProgress: ({ receivedBytes, sizeBytes }) => console.log(`${receivedBytes}/${sizeBytes}`),
  poll: true,
});

// S3 source (operator): the server downloads in the background, then you start it.
const objects = await client.backupDestinations.objects(destId);
const s3 = await client.databases.imports.create(dbId, { source: 's3', destinationId: destId, key: objects[0].key });
await client.databases.imports.wait(dbId, s3.id, { until: 'uploaded' });
await client.databases.imports.start(dbId, s3.id);

await client.traefik.customConfig.validate(yaml);   // { ok, errors, warnings }
await client.traefik.customConfig.set(yaml);        // a refusal's NineDeployError.details = { errors, warnings }
await client.traefik.customCertificates.upload({ name: 'wildcard', certPem, keyPem });
await client.settings.secretProviders.set('vault', {
  config: { address: 'https://vault.example.com', authMethod: 'token' },
  credentials: { token },                            // write-only; omit to keep the stored value
});
await client.settings.secretProviders.test('vault', { probePath: 'app/prod' });

// 0.15: terminals (operator). Create a session, then attach with its
// single-use ticket (valid 30 s) over protocol v1. Input written before the
// server's `ready` is held and flushed on `ready`.
const created = await client.terminals.create({ target: { kind: 'database', databaseId: dbId, mode: 'client' }, cols: 120, rows: 32 });
const shell = client.terminals.connect(created, {
  onData: (bytes) => process.stdout.write(bytes),
  onExit: ({ code }) => console.log(`exit ${code}`),
  onClose: ({ code, message }) => console.log(code, message),   // 4408 idle, 4409 max length, 4410 terminated, 4429 too many
}, { socketFactory: (url, protocols) => new WebSocket(url, protocols) });  // e.g. the `ws` package in Node
shell.write('\\dt\r');
shell.resize(160, 40);
// Or build the socket yourself: { url, protocols } = client.terminals.attachInfo(created)
// protocols = ['ninedeploy.terminal.v1', 'ninedeploy.ticket.<ticket>']
const { items, nextBefore } = await client.terminals.list({ status: 'active' });
await client.terminals.terminate(items[0].id);
await client.terminals.settings.set({ hostTerminalEnabled: true, password });   // step-up

// 0.15: traffic analytics (opt-in; settings and summary are operator only)
await client.traffic.settings.set({ enabled: true });   // recreates Traefik; on a network error, read settings.get() again
const summary = await client.traffic.summary({ range: '24h', top: 10 });
const svcTraffic = await client.traffic.service(serviceId, { range: '7d' });

// 0.15: access grants (workspace admin) and the caller's own access
await client.accessGrants.create(workspaceId, { email: 'dev@example.com', projectId, role: 'member' });
const grants = await client.accessGrants.list(workspaceId, { projectId });
await client.accessGrants.update(workspaceId, grants[0].id, { role: 'admin' });
await client.accessGrants.update(workspaceId, grants[0].id, { suspended: true });   // { suspended: false } reinstates; 409 grant_suspended_by_idp while SCIM holds it
await client.accessGrants.delete(workspaceId, grants[0].id);
const who = await client.access.project(projectId);   // [{ user, role, via: ['seat' | 'grant' | 'operator' | 'creator'] }]
const mine = await client.access.me();                // { grants, guestWorkspaces }

// 0.15: read-only access to any documented route
const spec = await client.api.get('/v1/openapi.json');
const backups = await client.api.get('/v1/databases/3/backups', { limit: 5 });

// Multi-node (operator unless noted). An older node agent answers 422 node_agent_outdated.
const nodes = await client.servers.list();            // + agent, features, isBuildServer, buildConcurrency, databases, swarmNodeId, swarmRole
await client.servers.update(nodeId, { isBuildServer: true, buildConcurrency: 2 });
await client.services.placement.set(serviceId, { buildOn: 'server', buildServerId: nodeId });   // null restores the default
const placement = await client.services.placement.get(serviceId);                               // any seat; also on services.get(id).placement
const transfers = await client.services.imageTransfers(serviceId, { limit: 20 });                // any seat
const shipped = await client.deploys.imageTransfers(deploymentId);
await client.volumes.create({ name: 'nd-svc-web-data', serverId: nodeId });
const nodeVolumes = await client.volumes.list({ serverId: nodeId });
await client.volumes.remove('nd-svc-web-data', { serverId: nodeId });
await client.databases.create({ name: 'db', engine: 'postgres', serverId: nodeId });             // + serverId, serverName, reachable on reads
await client.sources.update(sourceId, { allowOnNodes: true, password });                         // step-up
await client.sources.update(sourceId, { pinHostKeys: true });                                    // 0.15.8; off and resetHostKeys: true need `password`

// Swarm: init and enable need step-up; join/leave run through the node's agent
await client.swarm.init({ advertiseAddr: '10.0.0.1', password });
await client.swarm.settings({ enabled: true, password });
const swarm = await client.swarm.get();               // { enabled, localState, controlAvailable, managerAddr, nodes, warnings? }
await client.servers.swarmJoin(nodeId);               // 422 node_swarm_not_enabled: set AGENT_SWARM_MANAGER_VAR on the node
await client.servers.swarmLeave(nodeId);              // drains first; { drained, warnings? }
const tasks = await client.services.swarm(serviceId); // any seat; { stack: null } when not on Swarm

// 0.16.8: uptime monitors (reads follow service visibility; writes are operator only)
const monitor = await client.monitors.create({ name: 'site', kind: 'http', target: 'https://app.example.com/health' });
const monitors = await client.monitors.list({ serviceId });   // MonitorView[] with uptime { h24, d7, d30 }
const checks = await client.monitors.checks(monitor.id, { hours: 24 });   // 1–168, newest first
const { check } = await client.monitors.checkNow(monitor.id);  // { check, monitor }
await client.monitors.update(monitor.id, { enabled: false });  // pause; true resumes
await client.monitors.delete(monitor.id);

// Status pages (operator); `public(slug)` needs no login and never returns a target
const page = await client.statusPages.create({ slug: 'acme', title: 'Acme', monitorIds: [monitor.id], published: true });
await client.statusPages.update(page.id, { notice: 'Maintenance at 22:00' });   // page.path = '/status/acme'
const pages = await client.statusPages.list();
const publicView = await client.statusPages.public('acme');   // PublicStatusPage
await client.statusPages.delete(page.id);

// 0.16.9: canary releases (docker services on the panel host)
await client.services.update(serviceId, { canary: { steps: [10, 50], maxP95Ms: 800 } });   // the server fills in the defaults
await client.services.update(serviceId, { canary: null });                                 // off
const canary = await client.deploys.canary(serviceId);   // CanaryStatusView: { active: false } or step, weight, canary/stable stats
await client.deploys.promoteCanary(serviceId, canary.deploymentId!);   // 400 no_canary when none is running
await client.deploys.cancel(serviceId, canary.deploymentId!);          // stops it: all traffic back to the previous release

// 0.16.10: autoscaling (docker services on the panel host)
await client.services.update(serviceId, { autoscale: { maxReplicas: 4, target: 70 } });   // cpu by default; the server fills in the defaults
await client.services.update(serviceId, { autoscale: null });                            // off
const scaling = await client.services.autoscale(serviceId);   // AutoscaleStatusView: { enabled: false, replicas } or bounds, value, desired, holding, lastEvent

// 0.16.11: scale to zero (docker services on the panel host)
await client.services.update(serviceId, { sleepAfterMinutes: 30 });     // 5-1440 (SLEEP_AFTER_MIN / SLEEP_AFTER_MAX); null = never
const svc = await client.services.get(serviceId);                      // svc.sleepAfterMinutes, svc.asleepAt (ISO, null = awake)
await client.services.sleep(serviceId);   // { ok: true, asleep: true }; 400 cannot_sleep (the message says why), 409 sleep_failed
await client.services.wake(serviceId);    // { ok: true, status: 'running' }; 400 not_asleep, 409 wake_failed

// 0.16.12: a database copy per PR preview (postgres, the redis family, mysql, mariadb and mongodb, on the panel host and on a node; N13)
await client.services.update(serviceId, { previewDatabaseCopy: true });   // false = off (the default); member may change it
```

`GET /v1/servers` now carries `terminal: { host, container, reason? }` per node
(absent on older panels): a node needs agent v0.15.0 for terminals. Multi-node
panels add `agent`, `features` (with the "update the node agent" `reason`), the
build-server role, `databases` and the Swarm membership (`swarmNodeId`,
`swarmRole`); `GET /v1/services/:id` adds `placement`.

---

## 📜 4. OpenAPI 3.1 document (0.15)

`GET /v1/openapi.json` describes every HTTP route: its path, parameters,
request and response schemas, the minimum caller (`x-ninedeploy-floor`) and the
API-token scope it needs. It is served only behind login (a session, or a
coarse or unrestricted API token; fine-grained tokens are refused), with an
`ETag` so an unchanged document answers `304`. Add `?download=1` for a file
download.

```bash
curl -H "Authorization: Bearer $NINEDEPLOY_TOKEN" https://panel.example.com/v1/openapi.json?download=1 -o ninedeploy-openapi.json
```

Use it to generate clients in other languages, or to browse the API in any
OpenAPI viewer you run yourself. The panel does not bundle Swagger UI.
