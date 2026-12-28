import type { HelpTopic } from '../types.js';

// Written with unicode escapes (repo convention — see EnvCard.tsx) so the
// literal `${{…}}` vault syntax does not trip lint/suspicious/noTemplateCurlyInString.
const REF_INFISICAL = '\u0024\u007B\u007Binfisical:KEY\u007D\u007D';
const REF_DOPPLER = '\u0024\u007B\u007Bdoppler:KEY\u007D\u007D';

/** Help topics for the 14 tabs of a single service (/services/:id?tab=…). */
export const SERVICE_TAB_TOPICS: Record<string, HelpTopic> = {
  'service.overview': {
    title: 'Service · Overview',
    summary:
      'The landing tab of one service: live container state, resource usage and the latest deployment status — everything for the daily "is it up and is it okay?" check.',
    sections: [
      {
        heading: 'Quick actions',
        bullets: [
          'Start, Stop and Restart control the current container without a rebuild. Start is beside Deploy; Stop and Restart are under Service actions (the … button). In the Classic layout all three are in the page header.',
          'Deploy kicks off a new build + release (see the Deploys tab for history and rollback).',
          'The address under the name opens the service in a new tab. With several domains, or in the Classic layout, press Open site.',
          'The live log is on the Logs tab, and Service actions → Open a shell leads to a shell in the container. The Classic layout has Runtime logs and Exec in the page header.',
          'Clone, under Service actions, copies the service configuration and environment variables into a new service.',
        ],
      },
      {
        heading: 'Reading this tab',
        bullets: [
          'Status mirrors the container: running, stopped, deploying, error or idle.',
          'CPU load and memory usage are live, with the memory limit beside the value when one is set, and the history below.',
          'Details lists the port, health endpoint, limits and replicas (Runtime & Architecture in the Classic layout).',
          'For a service built from a repository, Repository Contents shows what the last analysis found.',
        ],
      },
      {
        heading: 'If something looks wrong',
        steps: [
          'Check the Deploys tab — did the latest run fail, and why (build log)?',
          'Open the Logs tab for the container\'s output (in the Classic layout, Runtime logs in the page header).',
          'Verify that the Health path in Settings matches an address your app answers.',
        ],
        tip: 'When a new release fails, the previous one usually keeps serving and the service still says running — so look at the latest deployment too, not only at the status.',
      },
    ],
    related: [
      { label: 'Service · Deploys', helpId: 'service.deploys' },
      { label: 'Service · Logs', helpId: 'service.activity' },
      { label: 'Monitoring', helpId: 'monitoring' },
    ],
  },

  'service.terminal': {
    title: 'Service · Terminal & Exec',
    summary:
      'An interactive shell into the running container — for debugging inside the exact environment your app runs in. Operator-only, and every session is written to the audit ledger.',
    sections: [
      {
        heading: 'Opening a shell',
        steps: [
          'Make sure the service is running — a shell needs a live container.',
          'Open this tab; a real terminal attaches to the container by itself and follows the panel size.',
          'When a session closes, the terminal says why: the shell exited, idle timeout, maximum length, terminated by an operator, or too many open terminals. Reconnect opens a new one.',
          'Work as usual; the session runs as the container\'s own user and filesystem.',
        ],
      },
      {
        heading: 'Good to know',
        bullets: [
          'The terminal shows the container\'s filesystem — changes are lost on the next deploy unless they are on a volume.',
          'It works for docker services. A pm2 service has no container to open, and the containers of a Compose stack are opened from the Docker page.',
          'The Activity page records who opened a session, when and for how long — not the commands typed.',
        ],
        tip: 'To run the same command regularly, add it under Scheduled jobs on the Environment tab instead of opening a shell each time.',
      },
    ],
    related: [
      { label: 'Service · File browser', helpId: 'service.files' },
      { label: 'Audit ledger (Activity)', helpId: 'activity' },
      { label: 'Terminal sessions', helpId: 'terminals' },
    ],
  },

  'service.architecture': {
    title: 'Service · Architecture',
    summary:
      'A visual map of this service: where its code or image comes from, its domains, how Traefik routes traffic to it, and the storage and databases it uses.',
    sections: [
      {
        heading: 'Using the graph',
        bullets: [
          'Follow the arrows from the domains through Traefik to the service. A host port you published goes straight to it.',
          'The storage node shows the primary volume mount; database nodes show managed engines attached to this service.',
          'Click a node for its details; a database also gets a link to its page.',
          'The instance-wide picture (every service at once) lives on the Topology page.',
        ],
      },
    ],
    related: [
      { label: 'Instance topology', helpId: 'topology' },
      { label: 'Service · Volumes', helpId: 'service.volumes' },
      { label: 'Service · Domains', helpId: 'service.network' },
    ],
  },

  'service.manifest': {
    title: 'Service · Manifest & Traefik',
    summary:
      'What Docker is really running for this service, read from the live container. It is read-only, and only instance operators can load it.',
    sections: [
      {
        heading: 'Reading it',
        bullets: [
          'Docker Compose Manifest is a Compose file written from the running container — not the .ninedeploy file in your repository.',
          'Traefik Dynamic Tags lists the Traefik labels on the container. It is often empty: NineDeploy hands its routes to Traefik in a file. See them under Live routing on the Domains tab.',
          'Docker Inspect Raw is the full output of docker inspect.',
        ],
      },
      {
        heading: 'Changing it',
        steps: [
          'Change the settings on the other tabs, or press Open in Creator to work on a .ninedeploy file for your repository.',
          'Redeploy — build and runtime settings apply on the next release.',
          'Re-open this tab, or press Refresh, to see the new container.',
        ],
        tip: 'Look here when the service behaves differently than the settings suggest: a setting saved after the last deploy is not in the running container yet.',
      },
    ],
    related: [
      { label: 'Manifest Creator', helpId: 'manifest-creator' },
      { label: 'Service · Domains', helpId: 'service.network' },
    ],
  },

  'service.compose': {
    title: 'Service · Compose File',
    summary:
      'The YAML of an inline compose stack — the stack you pasted when creating the service. Only shown for inline stacks; a git-repo compose service keeps its file in the repository.',
    sections: [
      {
        heading: 'Editing the stack',
        steps: [
          'Edit the YAML and press Save — the server validates it with the same preflight the create wizard runs.',
          'Press Save & redeploy (or redeploy later) — running containers only change on the next deploy.',
          'Under the editor, read whether the next deploy leaves a restorable release record. A bind or anonymous mount, a secret or config that is not a file on the host, a watch rule or a variable with no value keeps the record from being made; releases are recorded on the panel host only.',
          'A secret or config the stack reads from a file on the host is carried inside the record, in encrypted form, and a restore puts it back into the container where the service reads it. One read from a file next to the Compose file is refused: a stack in the panel has no other file, so name a file by its absolute path on the host.',
        ],
        tip: 'The routed compose service must still be declared in the file, or the save is refused.',
      },
    ],
    related: [
      { label: 'Service · Deploys', helpId: 'service.deploys' },
      { label: 'Service · Manifest & Traefik', helpId: 'service.manifest' },
    ],
  },

  'service.deploys': {
    title: 'Service · Deploys',
    summary:
      'The deployment history: every build + release run with its commit, trigger (user, webhook, cli or schedule), status and duration. Rolling back, cancelling and comparing runs happen here.',
    sections: [
      {
        heading: 'How a deploy runs',
        bullets: [
          'queued → building → deploying → running (or failed / cancelled). A release turns superseded when a newer one takes over.',
          'Blue-green, for docker services: the new container boots alongside the old one and must pass its health check before traffic flips.',
          'Not everything can overlap: a Compose stack, a pm2 service or a service with a published host port stops the old version first, so expect a short break.',
          'If the build fails, the previous release keeps serving untouched.',
          'A docker service built from a repository records its image; the run shows it under Immutable Docker artifact.',
        ],
      },
      {
        heading: 'Deploy now',
        steps: [
          'Press Deploy in the page header. It takes the branch, or the image, set in Settings.',
          'To deploy another branch, change Branch in Settings and save first.',
          'Watch the live build log; the run moves through building and deploying on its own.',
        ],
      },
      {
        heading: 'Roll back',
        steps: [
          'Find an earlier release in the list; failed and cancelled runs cannot be restored. In the Classic layout, point at it to see its icons.',
          'Press the Rollback icon. The dialog says what will happen: a recorded image runs again without a rebuild, otherwise the old commit is built again with today\'s settings.',
          'Confirm; the rollback appears as a new entry in the list. Data in volumes is not rolled back.',
        ],
      },
      {
        heading: 'Cancel an in-flight deploy',
        steps: [
          'Press the cancel (X) icon of the run while it is queued or in progress.',
          'The new container is discarded and the previous release goes on serving. A cancel in the last moments of a deploy can come too late.',
        ],
      },
      {
        heading: 'Config diff',
        body: [
          'Each run stores a snapshot of the service configuration. Select a finished run and open Config diff vs previous deploy to see which build settings, image, port or environment variable names changed, independent of the code. Changed values are not shown.',
        ],
      },
      {
        heading: 'Automatic deploys',
        body: [
          'Deploys can trigger themselves: create a webhook under Auto-deploy on the Environment tab, optionally with watch-path globs — it matches the service branch by default (override via the CLI), then add it to your Git host. Without watch paths every push to the branch deploys; with them, only pushes that touch those paths.',
        ],
        tip: 'If a run fails and an AI provider is set up, Diagnose failure reads the build log and explains the likely cause.',
      },
    ],
    related: [
      { label: 'Git sources & webhooks', helpId: 'sources' },
      { label: 'Service · Environment', helpId: 'service.environment' },
    ],
  },

  'service.ci': {
    title: 'Service · CI',
    summary:
      'Tests your code before it goes live: a script of yours runs in a container on a CI runner, and a deploy can wait until it passes.',
    sections: [
      {
        heading: 'Setting it up',
        steps: [
          'An operator first enrols a runner in Settings → CI runners. Without one, jobs wait in the queue.',
          'Under CI pipeline, choose the image the script needs (for example node:24) and write the script. It stops at the first command that fails.',
          'Name the service variables the job may read. It gets no others.',
          'Press Save pipeline, then Run now to try it.',
        ],
      },
      {
        heading: 'Options worth knowing',
        bullets: [
          'Run on every push to the service branch — starts a job without you.',
          'Deploy only what CI passed — a deploy waits as "waiting for CI" until its commit passes.',
          'Every job waits for an admin to approve it — for code you want to read first.',
          'Runner labels — only a runner that has all of them takes the job.',
        ],
        tip: 'A failing script is not tried again; the attempts only cover a runner that disappears during the job.',
      },
    ],
    related: [
      { label: 'Settings · CI runners', helpId: 'settings.ci-runners' },
      { label: 'Service · Deploys', helpId: 'service.deploys' },
    ],
  },

  'service.environment': {
    title: 'Service · Environment',
    summary:
      'The environment variables of this service, plus its attached databases, auto-deploy webhooks and scheduled jobs. Secrets are write-only and encrypted, and vault references resolve at deploy time.',
    sections: [
      {
        heading: 'Adding a variable',
        steps: [
          'Enter the key and value, mark it as a secret if it is sensitive. Edit as .env takes a whole file at once.',
          'Save, then redeploy — containers only see env vars from their release, so changes apply on the next deploy.',
        ],
      },
      {
        heading: 'Secrets',
        body: [
          'Secret values are encrypted at rest and write-only: after saving, the panel never displays them again. You can overwrite or delete a secret, but not read it back — rotate by replacing the value.',
        ],
      },
      {
        heading: 'Vault references',
        body: [
          `Instead of pasting values, reference an external vault: ${REF_INFISICAL} or ${REF_DOPPLER}. The reference is what the panel stores; the actual value is fetched from the vault provider (configured in Settings → Integrations) when the deploy runs.`,
        ],
      },
      {
        heading: 'Shared and injected values',
        bullets: [
          'Shared variables of a project (see the Projects page) reach every service in that project. The From projects card lists them; the service\'s own variable with the same name wins.',
          'Attached Databases puts the connection string of a managed database into the container under the name you choose, such as DATABASE_URL. It is not in the variable list; detach the database to remove it.',
        ],
        tip: 'Changed an env var but see no effect? The running container predates the change — deploy again.',
      },
      {
        heading: 'Scheduled jobs',
        body: [
          'Redeploy the service or run a command in its container on a schedule. Commands are for instance operators.',
          'In Compact, auto-deploy, scheduled jobs and preview values sit under Automation until the service uses them.',
        ],
      },
      {
        heading: 'Preview deployments',
        body: [
          'A git-backed service also has a preview-only set. Its values reach only the service’s pull-request previews (they override the non-secret values a preview inherits) and never the service itself. Previews never receive this service’s secrets, project-shared secrets or vault references, so put test or staging credentials here. A preview picks up changes on its next deploy.',
        ],
      },
    ],
    related: [
      { label: 'Service · Deploys', helpId: 'service.deploys' },
      { label: 'Managed databases', helpId: 'databases' },
      { label: 'Settings · Integrations (vault)', helpId: 'settings.integrations' },
    ],
  },

  'service.network': {
    title: 'Service · Domains',
    summary:
      'Everything edge-related for this service: hostnames, automatic TLS, ports, redirects and per-domain protection (passwords, allowlists, rate limits). Traefik applies the rules as soon as they are saved. The Classic layout calls this tab Network & Domains.',
    sections: [
      {
        heading: 'Adding a domain',
        steps: [
          'Enter the hostname and press Add; point its DNS at the server the service runs on (an A/AAAA/CNAME record, or let NineDeploy create a Cloudflare record for you). Generate URL gives you a ready-made address instead.',
          'If the domain shows pending, publish the TXT record it displays and press Verify. Until then it gets no traffic.',
          'A Let\'s Encrypt certificate is issued automatically once an ACME email is set in Settings → Security; without one, browsers warn about the certificate.',
          'If the address does not open, press Check DNS, then look at Live routing to see where the traffic really goes.',
        ],
      },
      {
        heading: 'Per-domain options',
        bullets: [
          'HTTPS on or off.',
          'Redirect from www to the apex domain, and your own redirect rules.',
          'Under Security: Basic authentication (per-domain user list).',
          'Under Security: IP allowlist.',
          'Under Security: rate limiting.',
        ],
      },
      {
        heading: 'Ports & health',
        body: [
          'The container port is on this tab, under Ports: Traefik forwards traffic to it. The Health path is in the service Settings tab and decides when a release is good enough to receive traffic. Direct Host Port Publishing opens a port on the server itself, without a domain.',
        ],
        tip: 'Set up the DNS challenge once (Settings → Security) to use one wildcard certificate for every name under your domain — useful for preview environments and many subdomains.',
      },
    ],
    related: [
      { label: 'Global domains list', helpId: 'domains' },
      { label: 'Traefik status page', helpId: 'traefik' },
      { label: 'Settings · Integrations (Cloudflare DNS)', helpId: 'settings.integrations' },
    ],
  },

  'service.volumes': {
    title: 'Service · Volumes & Storage',
    summary:
      'Attach named Docker volumes to this service at explicit container paths. What your app writes inside the container survives redeploys and rebuilds only on a volume.',
    sections: [
      {
        heading: 'Attaching a volume',
        steps: [
          'Press Attach Volume and create a new volume; operators can also pick an existing one that nothing uses.',
          'Set the absolute container path to mount it at (e.g. /app/data) and optionally mark it read-only.',
          'Press Attach — the panel queues the redeploy that mounts it. Detach also redeploys, and keeps the volume and its data.',
        ],
      },
      {
        heading: 'Persistence semantics',
        bullets: [
          'Both containers of a blue-green switch mount the same volume, so data written by the old release is seen by the new one.',
          'Anything outside a mounted volume (uploads written to the container layer, installed packages) disappears on the next release.',
          'Browse Files and Backups sit on each attached volume; both, like the fleet-wide Volumes page, are for operators.',
          'Files mounts a small text file, such as an nginx.conf, read-only into the container.',
        ],
        tip: 'Databases you manage through the Databases page wire up their volumes automatically — this tab is for your application\'s own state.',
      },
    ],
    related: [
      { label: 'Volumes page (fleet-wide)', helpId: 'volumes' },
      { label: 'Backups', helpId: 'backups' },
      { label: 'Service · File browser', helpId: 'service.files' },
    ],
  },

  'service.files': {
    title: 'Service · File Browser',
    summary:
      'A browser into the running container\'s filesystem: view, edit, upload, create, download and delete files without opening a shell. For instance operators.',
    sections: [
      {
        heading: 'Using it',
        steps: [
          'Make sure the service is running — the browser walks the live container.',
          'Navigate to a path, upload files, or edit a text file inline and save. Files over 1 MB cannot be opened here.',
        ],
      },
      {
        heading: 'What changes are safe',
        body: [
          'What you change outside a mounted volume lives in the current container only. A redeploy replaces the filesystem with a fresh image — copy anything you want to keep into a volume first, or better, into the repository.',
        ],
        tip: 'Great for quick inspections (config files, temp output); for anything durable use the Volumes & Storage tab so the data survives deploys.',
      },
    ],
    related: [
      { label: 'Service · Volumes', helpId: 'service.volumes' },
      { label: 'Service · Terminal', helpId: 'service.terminal' },
    ],
  },

  'service.framework': {
    title: 'Service · Framework',
    summary:
      'The result of repository auto-detection: the language and framework NineDeploy recognised, plus suggested install/build/start commands, port and environment variables for this repo. A service that runs a ready-made image has nothing to analyze.',
    sections: [
      {
        heading: 'Using the detection',
        steps: [
          'Review the detected stack (e.g. Next.js on Node 22, or a Python service). It is refreshed on every deploy; Read it again (Re-analyze in the Classic layout) does it now.',
          'The Compact layout lists only what differs from the service. A value you set yourself is not ticked; tick it to replace it. Apply fills the same fields as the build configuration in Settings and adds the ticked variables. The Classic layout has one button for the commands and port and one for the variables.',
          'Redeploy so the next release uses them; change anything in Settings when you need custom behaviour.',
        ],
      },
      {
        heading: 'When detection is wrong',
        body: [
          'Monorepos and unusual layouts can confuse auto-detection. Set the base directory and commands explicitly, in Settings or in a .ninedeploy manifest. A value set in Settings wins over the manifest, and the manifest wins over detection.',
        ],
      },
    ],
    related: [
      { label: 'Manifest Creator', helpId: 'manifest-creator' },
      { label: 'Service · Settings', helpId: 'service.settings' },
    ],
  },

  'service.settings': {
    title: 'Service · Settings',
    summary:
      'The service-level configuration: name, source, tags, build pack and commands, port and health check, restart policy, CPU/memory limits, scaling and more. The Compact layout shows the source, port and health path first. Everything else waits in closed groups whose line says what is set and which features are on.',
    sections: [
      {
        heading: 'Key options',
        bullets: [
          'Name — the display name used across the panel and in the audit ledger.',
          'Tags — the workspaces, projects and labels the service belongs to; filters use them.',
          'Build pack — auto, nixpacks, dockerfile and others, with base directory and install/build/start commands.',
          'Port & Health path — what Traefik forwards to and what decides a release is healthy. On the panel host the default check accepts any answer that is not a server error; HTTP readiness wants a 2xx or 3xx.',
          'Restart policy — whether Docker restarts a crashed container on its own.',
          'Resource limits — CPU and memory caps enforced by Docker.',
        ],
      },
      {
        heading: 'Export / import',
        body: [
          'Export in the page header downloads the service as a file: configuration, environment variables, domains and webhooks, but no volume data. Bring it into another panel with Import service on the Dashboard. Both are for instance operators. The file holds every secret in plain text, so store it safely.',
        ],
        tip: 'Save limits updates the running containers where Docker allows it, and says so when a redeploy is needed. Service settings such as the Health path apply on the next deploy.',
      },
    ],
    related: [
      { label: 'Service · Deploys', helpId: 'service.deploys' },
      { label: 'Service · Danger Zone', helpId: 'service.danger' },
      { label: 'Build placement and image transfers', helpId: 'service.build-placement' },
      { label: 'Running a service on Swarm', helpId: 'service.swarm' },
    ],
  },

  'service.activity': {
    title: 'Service · Logs',
    summary:
      'What this service prints and what happened to it: the live container output, its audit trail, shipped logs and reported errors. The Classic layout calls this tab Activity Logs.',
    sections: [
      {
        heading: 'Reading logs here',
        bullets: [
          'Runtime logs follows the live container (stdout/stderr) — what your app prints right now. In the Classic layout, open it with Runtime logs in the page header.',
          'Build logs, where compile/install failures live, are on the Deploys tab: select a run.',
          'Activity lists the audit events about this service (deploy, stop, restart), for operators only.',
          'Errors collects what a Sentry SDK in your app reports, once you create a DSN.',
        ],
      },
      {
        heading: 'Shipping logs elsewhere',
        body: [
          'To forward container logs to an external sink (syslog, Datadog, Vector), an operator configures a log drain in Settings → Log Drains. With a Loki drain, Search shipped logs also finds lines of containers that no longer exist.',
        ],
        tip: 'Build failing at a random step? Compare with the previous successful run\'s build log — the first diverging line usually names the culprit.',
      },
    ],
    related: [
      { label: 'Service · Deploys', helpId: 'service.deploys' },
      { label: 'Settings · Log Drains', helpId: 'settings.log-drains' },
      { label: 'Audit ledger (Activity)', helpId: 'activity' },
    ],
  },

  'service.danger': {
    title: 'Service · Danger Zone',
    summary:
      'Deleting the service, deliberately separated from the everyday controls. It cannot be undone.',
    sections: [
      {
        heading: 'Deleting the service',
        bullets: [
          'Type the service name, then press Delete service. It needs an admin role on the service.',
          'It removes the service, its containers, domains, webhooks, environment variables and deployment history.',
          'A deploy that is queued or running blocks it: cancel the deploy or wait for it.',
        ],
      },
      {
        heading: 'What deleting does NOT do',
        bullets: [
          'It does not delete volumes. Your data stays until an operator removes it on the Volumes page.',
          'It does not touch your Git repository or registry images.',
          'It does not remove DNS records at your provider — delete those yourself if the hostname will be reused.',
          'It does not delete database engines that were merely attached (they are independent services).',
        ],
        tip: 'Want the config but not the runtime? Press Stop in the page header instead of deleting — history and env survive a stop. An operator can also Export the service first.',
      },
    ],
    related: [
      { label: 'Service · Settings (export)', helpId: 'service.settings' },
      { label: 'Workspaces & access', helpId: 'workspaces' },
    ],
  },
};
