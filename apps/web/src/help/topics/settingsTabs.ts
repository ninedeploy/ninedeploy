import type { HelpTopic } from '../types.js';

// Unicode escapes per repo convention (see EnvCard.tsx) for the literal `${{…}}` syntax.
const REF_INFISICAL = '\u0024\u007B\u007Binfisical:KEY\u007D\u007D';
const REF_DOPPLER = '\u0024\u007B\u007Bdoppler:KEY\u007D\u007D';
const REF_VAULT = '\u0024\u007B\u007Bvault:path/to/secret#field\u007D\u007D';
const REF_AWS = '\u0024\u007B\u007Baws:secret-id\u007D\u007D';
const REF_AWS_KEY = '\u0024\u007B\u007Baws:secret-id#jsonKey\u007D\u007D';

/** Help topics for the sections of the Settings page (/settings?section=…). */
export const SETTINGS_TAB_TOPICS: Record<string, HelpTopic> = {
  'settings.account': {
    title: 'Settings · Account',
    summary:
      'Your own sign-in: password, linked single sign-on, passkeys, two-factor authentication and the sessions you are signed in on.',
    sections: [
      {
        heading: 'What lives here',
        bullets: [
          'Password change — it signs out every other session of your account and deletes your API tokens, so scripts that use one need a new one. Passkeys stay valid, so remove any you do not recognise.',
          'Single sign-on — link your account to an identity provider your instance offers.',
          'Passkeys — sign in with biometrics or a security key, without a password. They work only on the address you registered them on. Register more than one so a lost device does not lock you out. With two-factor on, adding one also asks for a code.',
          'Two-factor authentication, with recovery codes to keep outside the panel.',
          'Active sessions — see every device signed in as you and revoke any of them.',
        ],
        tip: 'See a session you cannot place? Revoke it and change your password — then check the Activity page for what was done.',
      },
      {
        heading: 'Setting up two-factor authentication',
        steps: [
          'Press Set up 2FA and scan the QR code with your authenticator app.',
          'Enter the 6-digit code from the app and press Enable 2FA.',
          'Save the recovery codes somewhere safe. They are shown only once, and each works once in place of a code.',
          'From then on, sign-in asks for a code after the password.',
        ],
        tip: 'New phone? Press Replace the authenticator app and enter a code from the old app, or a recovery code if you no longer have it. The old app keeps working until you confirm a code from the new one.',
      },
    ],
    related: [
      { label: 'Settings · Security', helpId: 'settings.security' },
      { label: 'Users (instance accounts)', helpId: 'users' },
    ],
  },

  'settings.appearance': {
    title: 'Settings · Appearance',
    summary:
      'How the panel looks for you: language, theme, layout and accent color. The choices are kept in this browser — nothing here affects other users.',
    sections: [
      {
        heading: 'Options',
        bullets: [
          'Language — the language of the panel and of this help.',
          'Theme — Dark or Light, with a quick toggle in the top-right header.',
          'Layout — Compact, the default, keeps rarely used tabs and settings out of the way; Classic shows every tab and setting.',
          'Accent color — recolours the active states across the whole interface.',
        ],
      },
    ],
    related: [{ label: 'Settings · Account', helpId: 'settings.account' }],
  },

  'settings.security': {
    title: 'Settings · Security',
    summary:
      'Your API tokens, who may sign up, and the panel’s own domain and certificates. Operators also find every issued credential, the panel allow-list and the terminal limits here.',
    sections: [
      {
        heading: 'API tokens',
        bullets: [
          'A token lets the CLI, CI jobs, scripts and MCP clients act as you, limited to the access you give it.',
          'Create one per integration, choose when it expires, and revoke it when done.',
          'The token is shown once, right after you create it: copy it then.',
        ],
        tip: 'Password, two-factor authentication, passkeys and sessions are on the Account section.',
      },
      {
        heading: 'Sign-up, domain and certificates',
        bullets: [
          'Allow open registration — when it is off, only existing users can sign in.',
          'ACME account email — needed for Let’s Encrypt certificates. Without it, SSL domains get a self-signed one that browsers warn about.',
          'NineDeploy Panel domain — opens the panel on your own domain with SSL. Point its DNS record to this server first.',
          'DNS challenge (wildcard SSL) — with an API token of your DNS provider, one certificate covers every direct subdomain (*.example.com).',
          'Template registry source — the address of a template list of your own for the Hub. A remote list is refreshed every 6 hours.',
          'Panel access (operators) — only the addresses you list can sign in to the panel.',
          'Automatic URLs (operators) — every service gets a URL of its own when it deploys, before you set up a domain.',
        ],
      },
      {
        heading: 'Credentials (operators)',
        bullets: [
          'One list of every token, key and secret the panel issued, for every member and service: API tokens, SCIM tokens, CI runners, node agents, registry webhooks, error-ingest keys, deploy hooks, status badges and the node enrolment secret.',
          'Each row shows its owner, how old it is, whether it still works and, where the panel tracks it, when it was last used. A value is never shown.',
          'The How to replace it column says who can replace it and where: the member it acts as, a member of its service, or an operator.',
          'Revoke ends a credential at once, whoever it belongs to. Tell its owner first: the panel does not re-issue it. A node’s secret is not revoked here; it leaves with its node.',
        ],
        tip: 'Start with the oldest and with the ones never used: a credential nobody remembers is the one to replace first.',
      },
      {
        heading: 'Terminals (operators)',
        bullets: [
          'Host shells are off by default. Turning them on asks for your password, and so does every host shell session.',
          'NINEDEPLOY_HOST_TERMINAL=off in the panel environment forbids host shells whatever the switch says.',
          'The idle timeout, maximum session length, the panel-wide cap and the history retention apply to every terminal.',
        ],
      },
    ],
    related: [
      { label: 'Terminal sessions', helpId: 'terminals' },
      { label: 'Settings · SSO & OIDC', helpId: 'settings.sso' },
      { label: 'Activity (audit ledger)', helpId: 'activity' },
    ],
  },

  'settings.sso': {
    title: 'Settings · SSO & OIDC',
    summary:
      'Sign-in through an external identity provider with OpenID Connect, GitHub or SAML, and automatic accounts for the provider’s users.',
    sections: [
      {
        heading: 'Connecting a provider',
        steps: [
          'Press Add Provider, or a Quick add button, and choose a slug: a short name such as google.',
          'At your provider (Authentik, Keycloak, Auth0, Google, …), create an OIDC application. Its redirect URI is your panel address followed by /v1/auth/oidc/<slug>/callback; the panel does not show it.',
          'Enter the issuer URL, client ID and client secret in the form. GitHub needs no issuer URL.',
          'Keep Enable SSO on login page ticked and press Create Provider — the login page gains the new sign-in button.',
        ],
      },
      {
        heading: 'Behaviour',
        bullets: [
          'Auto-enroll is ticked in a new provider: anyone it lets in gets a panel account on first sign-in. Fill in the allowed email domains, or untick it on a private instance.',
          'A new SSO user starts with a personal workspace of their own. Invite them to your workspace so they see its services.',
          'SAML providers are added lower on the page. They create no accounts: the user must already exist in the panel.',
          'SCIM provisioning lets the identity provider add users to a workspace and remove them.',
        ],
        tip: 'Keep at least one operator account with a working password — if the provider is down, SSO alone would lock everyone out.',
      },
    ],
    related: [
      { label: 'Settings · Security', helpId: 'settings.security' },
      { label: 'Workspaces', helpId: 'workspaces' },
    ],
  },

  'settings.integrations': {
    title: 'Settings · Integrations',
    summary:
      'The external services NineDeploy talks to: a vault provider (Infisical or Doppler), secret managers such as Vault/OpenBao and AWS Secrets Manager, and DNS providers that create records for your domains.',
    sections: [
      {
        heading: 'Vault provider',
        body: [
          `Configure Infisical or Doppler here, then reference secrets from any service env as ${REF_INFISICAL} or ${REF_DOPPLER}. Values are fetched at deploy time, so the panel never stores the plaintext.`,
        ],
        tip: 'A secret that cannot be read fails the deploy with a clear message — save the credentials, then press Test connection.',
      },
      {
        heading: 'Allowed workspaces',
        body: [
          'Secret references use credentials of the whole instance, so only services owned by an operator, or in a workspace ticked here, may use them. For any other service the deploy fails.',
        ],
      },
      {
        heading: 'DNS records',
        bullets: [
          'With a DNS provider set up, the panel creates the DNS record when you add a domain to a service, and deletes it with the domain.',
          'Cloudflare, Route 53, OVH, Porkbun and Hetzner can be set up here. Only one provider is active at a time. Namecheap keys can be saved, but are not used yet.',
          'Create a DNS record adds a single record by hand.',
        ],
        tip: 'Wildcard certificates and the template source of the Hub are on the Security section.',
      },
    ],
    related: [
      { label: 'Service · Environment (vault refs)', helpId: 'service.environment' },
      { label: 'Service · Network & domains', helpId: 'service.network' },
      { label: 'Hub (templates)', helpId: 'hub' },
      { label: 'Secret managers (Vault, AWS)', helpId: 'settings.secret-managers' },
    ],
  },

  'settings.secret-managers': {
    title: 'Settings · Secret managers',
    summary:
      'HashiCorp Vault / OpenBao (KV v2), AWS Secrets Manager and others, configured by an operator under Integrations. They run beside the Infisical / Doppler provider and resolve references at deploy time.',
    sections: [
      {
        heading: 'Reference syntax',
        bullets: [
          `${REF_VAULT}: a field of a KV v2 secret; the path is relative to the configured mount.`,
          `${REF_AWS}: the whole SecretString of a secret (a name or a full ARN).`,
          `${REF_AWS_KEY}: one key of a JSON SecretString.`,
          'Google Secret Manager, Azure Key Vault, 1Password and a command on the panel host work too; the page shows how to write each reference.',
        ],
        tip: 'While one of these providers is not configured or is disabled, its references stay literal and the deploy log warns, so the container receives the reference text rather than a secret.',
      },
      {
        heading: 'Credentials',
        bullets: [
          'Vault: a token (use a periodic token; it is not renewed) or an AppRole role id and secret id. Enterprise / OpenBao namespaces are supported.',
          'AWS: an access key id and secret access key, optionally assuming a role (with an external id). Instance and ECS roles are not supported.',
          'Credentials are write-only: leave a field blank to keep the stored value. Test connection proves them, optionally reading a probe path or secret.',
          'Addresses must be https. A Vault on http or a private IP needs NINEDEPLOY_ALLOW_PRIVATE_EGRESS=1.',
        ],
      },
      {
        heading: 'Who may use references',
        body: [
          'The "Allowed workspaces" list on the same page governs every provider: only services owned by an operator, or in an allowed workspace, may resolve references.',
        ],
      },
    ],
    related: [
      { label: 'Settings · Integrations', helpId: 'settings.integrations' },
      { label: 'Service · Environment (vault refs)', helpId: 'service.environment' },
    ],
  },

  'settings.ai': {
    title: 'Settings · AI Diagnosis',
    summary:
      'Bring your own key: one AI provider, model and API key for the whole instance, used to explain failed deploys and to read the logs of a running service.',
    sections: [
      {
        heading: 'Setting it up',
        bullets: [
          'Provider — Claude (Anthropic), or any OpenAI-compatible endpoint: OpenAI, a gateway or a local model server.',
          'Base URL — the address of that endpoint. For Claude you can leave it empty.',
          'Model — the model name the provider expects.',
          'API key — stored encrypted; the form never shows it again. Leave it empty to keep the stored key.',
        ],
        tip: 'The last part of the log is sent to the provider with known secrets masked. Masking can miss some, so pick a provider you trust with your logs.',
      },
      {
        heading: 'Where you use it',
        bullets: [
          'Diagnose failure, on the Deploys tab of a service whose deploy failed.',
          'Analyze, on the runtime logs of a service.',
          'Investigate firing alerts — ticked here, the logs of a service are read when its alert rule fires, and the answer appears under the rule in Monitoring.',
          'It spends the key’s budget, so only operators and members of a workspace an operator owns can use it.',
        ],
      },
    ],
    related: [{ label: 'Service · Deploys', helpId: 'service.deploys' }],
  },

  'settings.notifications': {
    title: 'Settings · Notifications',
    summary:
      'Where the panel talks to you: channels such as Telegram, Discord, Slack, Microsoft Teams, email, ntfy, Matrix, PagerDuty or a webhook, and which events each one gets.',
    sections: [
      {
        heading: 'Adding a channel',
        steps: [
          'Press + Add channel, pick the service and enter its token, address or webhook URL.',
          'Choose the events it should get: deployments, alerts, databases, domains, backups and more.',
          'Send a test notification — it must arrive before alerts will be useful.',
        ],
      },
      {
        heading: 'Managing channels',
        bullets: [
          'Pause stops a channel without deleting it.',
          'The event filter decides what a channel gets; an empty filter means every event.',
        ],
      },
      {
        heading: 'Alert rules',
        bullets: [
          'You create them on the Monitoring page, not here.',
          'A rule watches a value such as CPU, memory, disk or the days left on a certificate.',
          'You get a notification when the value stays past the limit, and another when it is back to normal. They go to every active channel whose filter lets alerts through.',
        ],
        tip: 'One quiet channel is worth ten noisy ones: start with certificate and disk alerts, and add more only when you actually act on them.',
      },
    ],
    related: [
      { label: 'Monitoring', helpId: 'monitoring' },
      { label: 'Settings · Integrations', helpId: 'settings.integrations' },
    ],
  },

  'settings.log-drains': {
    title: 'Settings · Log Drains',
    summary:
      'Copy container logs to a system outside the panel, such as Grafana Loki, Datadog, Elasticsearch, Splunk, syslog or your own HTTP address. You can still read them in the panel.',
    sections: [
      {
        heading: 'Adding a drain',
        steps: [
          'Press Add Log Drain, choose the sink type and enter the address (and the key, if required).',
          'Choose one service, or leave All Services.',
          'Press Save Log Drain. The drain is active at once.',
          'Press Test Connection on its row, then check that log lines arrive in your sink.',
        ],
      },
      {
        heading: 'What gets shipped',
        body: [
          'What the running containers of Docker and Compose services print. For a Compose service this is its primary container only. Build logs and database logs stay in the panel.',
          'If the destination does not answer, the logs are kept encrypted and sent again later; the row of the drain says so.',
        ],
        tip: 'Drains ship what the container prints — if a service logs nothing, a silent drain is not a broken drain.',
      },
    ],
    related: [
      { label: 'Service · Activity logs', helpId: 'service.activity' },
      { label: 'Database · Logs', helpId: 'database.logs' },
    ],
  },

  'settings.storage': {
    title: 'Settings · Storage & Prune',
    summary:
      'How full the disk of this host is, and the automatic Docker cleanup that stops a busy panel from filling it.',
    sections: [
      {
        heading: 'Automatic cleanup',
        bullets: [
          'The panel checks the disk every hour and cleans up when usage passes the threshold (85% unless you change it).',
          'The maximum age keeps newer images, build layers and stopped containers: only those older than this are removed (168 hours = 7 days).',
          'Cleanup targets — unused Docker images, the build cache, stopped containers and unused volumes without a name. Stopped containers of other programs on this server are removed too; services you stopped in the panel stay. Volumes are off by default, and the age limit does not protect them.',
          'Press Save cleanup settings to keep your changes.',
        ],
      },
      {
        heading: 'When disk is already full',
        steps: [
          'Press Clean up now. It uses the saved targets and age, and asks first.',
          'If that frees too little, save a lower maximum age and run it again.',
          'On the Volumes page, remove retained volumes you no longer need.',
          'Leave the automatic cleanup enabled so it does not happen again.',
        ],
        tip: 'The build cache is what makes repeated deploys fast — clear it in an emergency, but do not set the age so low that it is always gone.',
      },
    ],
    related: [
      { label: 'Docker page', helpId: 'docker' },
      { label: 'Monitoring', helpId: 'monitoring' },
    ],
  },

  'settings.firewall': {
    title: 'Settings · Firewall (UFW)',
    summary:
      'The host-level packet filter: toggle UFW and manage inbound port rules. This is real host security — a wrong rule here can lock you out of the server. It needs a Linux server with UFW installed.',
    sections: [
      {
        heading: 'Using it safely',
        steps: [
          'If SSH uses a port other than 22, allow that port first. The panel opens port 22 and its own port by itself when you enable the firewall.',
          'Press Apply VPS Profile: it allows 22, 80 and 443 and turns the firewall on. Every other inbound port is then blocked.',
          'Add or remove rules as needed; the panel applies them to the host immediately.',
        ],
      },
      {
        heading: 'What it does not cover',
        body: [
          'Ports a container publishes on the host are opened by Docker, ahead of UFW: a rule here does not close them. Remove the port mapping, or give it an allow list on the service.',
          'Service-to-service traffic rides the internal Docker network and needs no rule.',
        ],
        tip: 'Enable UFW only with a working console/SSH fallback at hand — a firewall you cannot reach is a server you cannot reach.',
      },
    ],
    related: [
      { label: 'Traefik (public entrypoint)', helpId: 'traefik' },
      { label: 'Tunnels (no open ports)', helpId: 'tunnels' },
    ],
  },

  'settings.config': {
    title: 'Settings · Config Center',
    summary:
      'A key-value store for the whole instance, grouped by plugin: the settings plugins read, in one place.',
    sections: [
      {
        heading: 'Using it',
        bullets: [
          'Settings a plugin declares have a type, such as text, number, yes/no or JSON. A key you add yourself with New Setting is plain text.',
          'A setting marked as secret is stored encrypted and shown masked until you reveal it.',
          'A saved value is used the next time the plugin reads it.',
          'A key nothing reads has no effect: add one only when a plugin asks for it.',
        ],
        tip: 'If a setting has a page of its own, change it there — the Config Center is for what has no page.',
      },
    ],
    related: [
      { label: 'Settings · System', helpId: 'settings.system' },
      { label: 'Settings · Plugins', helpId: 'settings.plugins' },
    ],
  },

  'settings.plugins': {
    title: 'Settings · Plugins',
    summary:
      'The extension surface: see the installed plugins, and install official or community ones that add pages, menu entries or integrations to the panel.',
    sections: [
      {
        heading: 'Managing plugins',
        bullets: [
          'Browse Marketplace lists the plugins you can install. Only operators can install, disable or uninstall one.',
          'Installed plugins appear in the sidebar under Extensions when they register menu entries.',
          'Disable stops a plugin and keeps its settings. Uninstall Plugin also deletes the settings it saved.',
          'Treat third-party plugins with the same care as any code you run on your server.',
        ],
      },
    ],
    related: [
      { label: 'Settings · Config Center', helpId: 'settings.config' },
      { label: 'About', helpId: 'about' },
    ],
  },

  'settings.system': {
    title: 'Settings · System',
    summary:
      'The panel’s version and the server it runs on: host resources, image storage, which updates you are offered, and the security updates of the operating system.',
    sections: [
      {
        heading: 'What you see here',
        bullets: [
          'The installed version, and whether a newer release is available.',
          'Update channel — Every release offers each version as soon as it is out; Stable waits seven days, except for security fixes.',
          'OS security updates — what is waiting on the server itself.',
          'CPU, memory and disk of the host, and how much space Docker images use.',
        ],
      },
      {
        heading: 'Updating the panel',
        steps: [
          'Press Update & Restart on the About page, or in the banner that appears when a release is available.',
          'Confirm. The panel saves a copy of its database, installs the release and restarts; the page reconnects by itself.',
          'Check the version on the About page afterwards.',
        ],
        tip: 'Update during a quiet window: the panel is down for roughly 5–15 minutes, while your deployed services keep running.',
      },
    ],
    related: [
      { label: 'About (version & changelog)', helpId: 'about' },
      { label: 'Backups', helpId: 'backups' },
      { label: 'Settings · Migration', helpId: 'settings.migration' },
    ],
  },

  'settings.panel-backup': {
    title: 'Settings · Panel backup',
    summary:
      'Scheduled backups of the panel itself — its database, master key, .env and Traefik config — encrypted with a recovery passphrase and kept in an S3 backup destination.',
    sections: [
      {
        heading: 'Turning it on',
        steps: [
          'Add an S3-compatible bucket on the Backups page, under Off-site destinations.',
          'Pick it here, set a schedule (5-field cron) and how many backups to keep.',
          'Set a recovery passphrase of at least 12 characters and store it in a password manager — NOT on this server.',
          'Turn on Scheduled backups and press Save panel backup settings.',
          'Use "Back up now" once and check the run succeeds.',
        ],
        tip: 'Without the recovery passphrase no panel backup can be opened, by anyone. Changing it later only affects new backups.',
      },
      {
        heading: 'Restoring on a new server',
        steps: [
          'Install the same (or a newer) NineDeploy version and sign in.',
          'Add the same bucket on the Backups page, under Off-site destinations.',
          'Open this section, list that destination, choose a backup and Restore with the passphrase. Everything in the new panel is replaced.',
          'Restart NineDeploy. Offline alternative: `ninedeploy system panel-backup decrypt` then `ninedeploy system import`.',
        ],
        tip: 'If the panel reads its master key from NINEDEPLOY_MASTER_KEY, the backup does not contain the key. Keep it with the passphrase.',
      },
      {
        heading: 'What is not included',
        body: [
          'App volumes and managed database data are covered by their own backups (Backups page). Docker images are rebuilt or pulled on redeploy.',
        ],
      },
    ],
    related: [
      { label: 'Settings · Migration', helpId: 'settings.migration' },
      { label: 'Backups', helpId: 'backups' },
    ],
  },

  'settings.migration': {
    title: 'Settings · Migration',
    summary:
      'Export the whole panel to one file and import it on another server: its database, encryption key, Traefik config and .env.',
    sections: [
      {
        heading: 'Exporting an instance',
        steps: [
          'Press Export backup — your browser downloads one file with the state of the panel.',
          'Store the file off this server, together with database/volume backups if you need data too.',
        ],
        tip: 'The file is not encrypted and holds the encryption key of the panel: keep it as safe as a password.',
      },
      {
        heading: 'Importing on a new host',
        steps: [
          'Install the same (or newer) NineDeploy version on the target host.',
          'Press Import backup and choose the file. It replaces everything in the panel on that host.',
          'Restart NineDeploy.',
          'Bring data over with your backups (database and volume backups) and verify services start.',
        ],
        tip: 'The panel and your data travel separately: this file carries the setup, the Backups page carries the data of your apps and databases.',
      },
    ],
    related: [
      { label: 'Settings · System', helpId: 'settings.system' },
      { label: 'Settings · Panel backup', helpId: 'settings.panel-backup' },
      { label: 'Backups', helpId: 'backups' },
    ],
  },

  'settings.ci-runners': {
    title: 'Settings · CI runners',
    summary:
      'Machines that run the CI jobs of service pipelines. A runner pulls jobs from the panel over HTTPS with a token of its own; the panel never connects to it.',
    sections: [
      {
        heading: 'What lives here',
        bullets: [
          'Add a runner with a name, its labels (such as linux and x64) and how many jobs it runs at the same time, from 1 to 32.',
          'Its token is shown once and only its hash is stored. Start the runner on its machine with that token, as the CI runners guide shows.',
          'Use a machine of its own for a runner: jobs can reach whatever its network reaches.',
          'The list says which runners are online, seen within the last 90 seconds, and refreshes itself.',
          'A job names labels; a runner must carry every one of them to take it.',
          'Revoking a runner stops it taking jobs, and the jobs it was running go back to the queue.',
        ],
        tip: 'A pipeline that gates deploys needs a runner that is online, or its deploys wait.',
      },
    ],
    related: [{ label: 'Settings · Deploy freeze', helpId: 'settings.deploy-freeze' }],
  },
};
