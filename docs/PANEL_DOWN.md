# What keeps serving while the panel is down

The panel is one process, and a lot keeps answering without it. This page
lists, for each kind of resource, what happens while the panel's process is
stopped — a crash, a service stop, an upgrade — and on a reboot of a panel
host or a node, and where each claim is written in the code. It is the
inventory of work item O3. The companion page [What a panel restart keeps and
loses](RESTART_STATE.md) covers what happens in the minute the panel comes
back.

## What keeps serving

Everything that is already running keeps running. The panel starts
containers; it is not part of their data path afterwards, and nothing in it
is needed for a running container to answer.

| What | Why it keeps serving | Where the claim is written |
| --- | --- | --- |
| A Docker service on the panel host | Its container runs with `restart: unless-stopped`; a stopped panel is not a stop, and a reboot restarts it. | `engine/builders/remoteRun.ts` |
| A Compose stack | The panel applies the platform restart policy (`unless-stopped`) after every deploy, because a compose file without a `restart:` line would otherwise leave every container dead after a reboot; a file that declares its own keeps it. | `engine/builders/remoteCompose.ts`, the agent's applier `agent.ts` |
| A managed database | Its container runs with `restart: unless-stopped`, like a service. | `engine/database.ts` |
| A standby replica, and its database's PITR archive | The standby runs `unless-stopped`; the WAL archive is a volume, not a process — it receives nothing while the panel is down, and the segments it holds stay readable. | `engine/postgresStandby.ts`, `engine/pitrCheckpoint.ts`, [Databases and backups](DATABASES_BACKUPS.md) |
| Traefik, and every domain routed through it | Traefik runs `unless-stopped` and reads its routing from the dynamic configuration files the panel wrote — routing needs no panel in the path. A domain without forward auth keeps answering. | `engine/proxy.ts` |
| A published host port | Answered by the container and Docker directly. | — |
| A service on a node, and its node's other containers | The node's containers run `unless-stopped`, applied by the agent the same way the panel host applies it. | `agent.ts` (the agent image's service start and compose applier) |
| A Swarm service | Its running tasks keep answering. But the panel host is the only manager: when a member reboots while the panel **host** (not only the panel) is down, its tasks do not run there while the panel host is away. | `engine/swarmDeploy.ts`, `lib/projectOverlay.ts` |
| The node agent itself | Its container runs `--restart unless-stopped`; it keeps listening for the panel's calls, which simply do not come while the panel is down. | `packages/schemas/src/agentCommand.ts` |
| A database a service reaches by name | The data path is container-to-container on a bridge; the panel resolved the name into the environment at deploy time. | `engine/builders/remoteRun.ts` (the connection string is environment, not a lookup) |

The installer enables Docker at boot on every host it provisions (the panel
host and every node), so the reboot half of each row holds: the daemon comes
back, and the restart policies bring the containers with it.

## What stops

The panel is the loop for everything below. None of it loses data that a
container holds; the losses are decisions not taken and work not done until
the panel returns — and [what a restart recovers](RESTART_STATE.md) at boot.

| What stops | What that means while the panel is down | The loop's home |
| --- | --- | --- |
| Deploys, builds and previews | Nothing new deploys; a queued deploy waits in the queue. Existing previews keep running (they are containers). | `plugins/worker.ts` |
| Deploy hooks, registry webhooks, SCIM, error ingest, status badges | They arrive at the panel's HTTP listener, which is not answering. | `modules/*` |
| Git polling | Due repositories are not polled; the poller polls what is due when it returns. | `plugins/gitPoller.ts` |
| CI jobs | Jobs are not scheduled and runners are not re-leased (a lease sweep at boot gives a runner's job back). | `plugins/ciScheduler.ts`, `plugins/githubRunnerScheduler.ts` |
| Scheduled backups, PITR sweeps, and the automatic failover of a standby | No backup is taken and none is refused. **A dead primary is not handed over while the panel is down** — the failover monitor lives in the panel. A standby keeps streaming (or waiting) and keeps serving reads where it is one. | `plugins/backupScheduler.ts`, `plugins/pitrScheduler.ts`, `plugins/databaseStandbys.ts`, `plugins/primaryRecovery.ts` |
| Major-upgrade sweeps, node-database sweeps | An upgrade interrupted by the panel stopping is finished by the boot sweep. | `plugins/nodeDatabases.ts`, `plugins/databaseImports.ts` |
| Housekeeping and pruning | No pruning: images, logs and rows keep what their retention would have removed. | `plugins/housekeeping.ts` |
| Image scans and their deploy gate | No rescans; the gate holds the policy it last stored. | `plugins/imageScanScheduler.ts` |
| Traffic analytics | The access log keeps growing on disk; nothing parses it. The reader resumes from its stored cursor when the panel returns — the gap is a gap in samples, not a loss of the log. | `lib/trafficAnalytics.ts` |
| Metrics, disk sampling and the OTLP export | No samples and no spans for the window. | `plugins/collector.ts`, `plugins/observability.ts` |
| Log drains | Container logs accumulate in Docker; nothing ships them. | `plugins/logShipper.ts` |
| Auto-update checks, the panel's own backup | No check, no backup. | `plugins/autoUpdateScheduler.ts`, `plugins/panelBackupScheduler.ts` |
| Instance GitOps checks | The file is not polled and nothing is applied. | `plugins/gitopsScheduler.ts` |
| Node lifecycle: joins, enrollment, rekeys, cloud-node scheduling | A node that is already enrolled keeps serving; nothing new joins. | `plugins/nodeLifecycle.ts`, `plugins/cloudNodeScheduler.ts` |
| Terminals, the panel UI and API, MCP, SSO callbacks, wake | All served by the panel's listener. A wake-on-request cannot be answered. | `plugins/terminals.ts`, `modules/*` |
| The autoscaler, the restart limiter | Samples stop, so no scaling decision is taken; the limiter is moot — while the panel is down nothing restarts containers at all. | `plugins/autoscaler.ts`, `plugins/restartLimiter.ts` |

One kind of domain stops with the panel that would otherwise keep answering:
a domain protected by **forward auth**. Traefik asks the panel's
`/_nd/fa/verify/<domain id>` about every request, so while the panel is down
the protected domain fails closed — the panel not answering denies the
request. This is deliberate: a node's proxy does not route protected domains
at all, for the same reason (fail closed, G2.3). A plain domain has nothing
to ask and keeps answering.

## A reboot of a host

| What reboots | What comes back, and how | Where |
| --- | --- | --- |
| The panel host | Docker is enabled at boot by the installer; the panel starts as the `ninedeploy` systemd service (`Restart=always`, 5 s) on a bare-metal install, or as the `ninedeploy` compose project (`restart: unless-stopped`) in Docker mode; Traefik, the services, the databases and the standbys come back on their restart policies. Then the panel's boot recovery runs — [what a restart keeps and loses](RESTART_STATE.md). | `install.sh`, `systemd/ninedeploy.service`, `engine/proxy.ts` |
| A node | Docker is enabled at boot by the provisioner; the agent container and the node's services come back on `unless-stopped`. Nothing on the node needs the panel to come back first. | `engine/serverProvisioner.ts`, `packages/schemas/src/agentCommand.ts`, `agent.ts` |

## Undecided

Whether a second host can take the panel's job while the first is down — a
standby panel — is the owner's decision, recorded as open in
[Current status](CURRENT_STATUS.md). Everything on this page holds whether or
not that decision is ever taken: it describes the one panel this repository
ships.
