import type { HelpTopic } from '../types.js';

export const SYSTEM_TOPICS: Record<string, HelpTopic> = {
  activity: {
    title: 'Activity (Audit Ledger)',
    summary:
      'The record of what happened on this panel: who did what, to what, and when. It covers service changes, deploys, rollbacks, environment edits, terminal sessions, users and tokens. Operators only.',
    sections: [
      {
        heading: 'Reading the ledger',
        bullets: [
          'Every row names the action, what it touched and who did it, newest first. Inspect shows the details; in Compact, press the entry itself.',
          'Terminal sessions appear here too, including shells on a server.',
          'Search and filter the list, or save it with Export CSV or Export JSON (in Compact, under •••).',
          'The pulse icon at the top right opens a short live version of this feed, called Events.',
        ],
      },
      {
        heading: 'Investigating an incident',
        steps: [
          'Find the time window and scan the actions around it.',
          'Read what each entry touched to see which service or database was touched, then open that page.',
          "On the service's Deploys tab, open a deploy and read its config diff to see what changed in the settings.",
        ],
        tip: 'Entries are kept for 90 days, then deleted. Export the list if you need it for longer.',
      },
    ],
    related: [
      { label: 'Service · Activity logs', helpId: 'service.activity' },
      { label: 'Users', helpId: 'users' },
    ],
  },

  monitoring: {
    title: 'Monitoring',
    summary:
      'Live CPU, memory and disk use of the server, and CPU and memory use of every running service and database. Alert rules are further down the page.',
    sections: [
      {
        heading: 'What to watch',
        bullets: [
          'Disk: it fills up quietly. Docker images and build cache grow over time; clean them up in Settings → Storage & Prune.',
          "Memory: a container that goes over its limit is killed (OOM). Raise the limit in the service's Settings tab, or on its card here (choose the cards above the list).",
          'CPU spikes right after a deploy are usually the health check and app warm-up, not a problem.',
        ],
      },
      {
        heading: 'Alerts',
        body: [
          'Operators add rules under Alert Rules on this page: CPU, memory, disk, certificate expiry, a server that is offline, error rate and response time. A rule fires when the limit is passed for long enough, and recovers by itself. The channels that receive the messages (email, Telegram, Slack and others) are set in Settings → Notifications.',
        ],
        tip: "The page starts with the panel's own server. Click another server's card at the top to see that server's numbers.",
      },
    ],
    related: [
      { label: 'Dashboard', helpId: 'dashboard' },
      { label: 'Docker page', helpId: 'docker' },
      { label: 'Settings · Notifications', helpId: 'settings.notifications' },
    ],
  },

  doctor: {
    title: 'Doctor',
    summary:
      "A check-up of the panel's server: it compares what the panel believes with what Docker really runs, and lists what is broken, left behind or about to run out. On the other nodes it checks the Docker networks. Operators only.",
    sections: [
      {
        heading: 'What it looks for',
        bullets: [
          'Services and databases marked running whose container has stopped or is gone.',
          'Leftovers without an owner: exited containers, volumes and networks.',
          'Disk space: a disk that is filling up, unused image layers and build cache you can take back.',
          'Deploys and databases stuck halfway for hours.',
          'Point-in-time recovery that turned itself off, and a standby database that no longer follows.',
          'A node with few Docker networks left, before a new service fails to start there (its agent must be 0.24.2 or newer).',
        ],
      },
      {
        heading: 'Fixing a finding',
        steps: [
          'Start with what is broken (Classic layout: critical), then what is worth a look (warn). The rest can wait.',
          'Read the detail line; it names the service, volume or container.',
          'Press Fix. Fixes that remove something ask you to confirm. The panel looks at the live state again first and does nothing if the problem is already gone.',
          'A finding without a Fix button needs you: its detail line says what to do.',
        ],
        tip: 'Fixing a volume deletes the data in it for good. If you are not sure what it held, look at it on the Volumes page first.',
      },
      {
        heading: 'When to run it',
        body: [
          'Opening the page scans, and Look again (Classic layout: Scan) repeats it. It is most useful after a server restart, when the disk fills up, or when a service is shown as running but does not answer.',
        ],
      },
    ],
    related: [
      { label: 'Monitoring & metrics', helpId: 'monitoring' },
      { label: 'Volumes', helpId: 'volumes' },
      { label: 'Docker', helpId: 'docker' },
      { label: 'Servers & nodes', helpId: 'servers' },
    ],
  },

  docker: {
    title: 'Docker',
    summary:
      'A look at Docker itself on this server: running containers, images, and recent Docker events. This page only shows things; it changes nothing. Operators only, in Advanced view.',
    sections: [
      {
        heading: 'What lives here',
        bullets: [
          'Containers: the running ones. Inspect (in Compact, the container\'s name) shows the Compose file, the Traefik labels and the raw Docker data of one.',
          'Images: the total size, how much could be freed, and the biggest images.',
          'Docker events of the last hour, such as a container starting or stopping.',
        ],
      },
      {
        heading: 'Freeing disk space',
        body: [
          'Cleaning up is done in Settings → Storage & Prune, or with Prune images on the Volumes page. It is safe for running services; an image that was removed is downloaded or built again when it is next needed. Clean up when the disk is getting full, not as a habit: the build cache is what makes deploys fast.',
        ],
        tip: 'A container you do not recognise may belong to a Compose service or be a leftover. The Doctor page lists the leftovers.',
      },
    ],
    related: [
      { label: 'Monitoring', helpId: 'monitoring' },
      { label: 'Networks', helpId: 'networks' },
    ],
  },

  sources: {
    title: 'Sources (Git credentials & webhooks)',
    summary:
      'Credentials for private Git repositories (access tokens, SSH deploy keys and GitHub Apps) and for private image registries. Operators only. This page also explains the webhooks that deploy a service on every push.',
    sections: [
      {
        heading: 'Adding a Git credential',
        steps: [
          'Create a read-scoped token (or deploy key) at your Git host.',
          'Press New source, choose the type and paste the token or key. Then test the token from its menu (Classic layout: on its card).',
          'Choose it when you deploy from Git. With a token, the wizard lists your repositories.',
        ],
        tip: 'A token is sent only to its own server: github.com, gitlab.com, bitbucket.org or the base URL. For another server, such as GitHub Enterprise with a personal token, press Edit beside the hosts and add its name.',
      },
      {
        heading: 'GitHub App (recommended for GitHub)',
        steps: [
          'Under GitHub Apps, press Create GitHub App (personal account or organization) and confirm on GitHub. For GitHub Enterprise Server use Add manually (GHES).',
          'Install the App on the repositories you deploy. Each installation becomes a "gh-app:<account>" source.',
          'Pick that source when you deploy, or move an existing service to it with Migrate to GitHub App in its Settings tab. One App webhook then deploys every linked service.',
        ],
        tip: 'Every clone gets a new token that expires within an hour and opens one repository, unless you widen it. Commit statuses and PR comments have their own switches on each service.',
      },
      {
        heading: 'Auto-deploy webhooks',
        steps: [
          "On the service's Environment tab, press New under Auto-deploy. Watch paths limit it to pushes that touch certain folders. It follows the service's branch; the CLI can set another one.",
          'Copy the Payload URL and the Secret. The secret is shown only once.',
          'Add both as a push webhook in GitHub, GitLab or Gitea. A push that matches the branch and the paths then starts a deploy.',
        ],
      },
      {
        heading: 'PR previews',
        body: [
          "A service can also get a temporary copy for each pull request. Turn it on in the service's Settings tab, under Ephemeral PR / MR Preview Deployments, and let the webhook send pull request events. The copy is removed when the pull request closes, unless you turn that off.",
        ],
        tip: 'Deploy keys are per-repository and least-privilege; a fine-grained PAT is more convenient when one credential must see many repos.',
      },
    ],
    related: [
      { label: 'Services list', helpId: 'services' },
      { label: 'Service · Deploys', helpId: 'service.deploys' },
      { label: 'Allowing a credential on nodes', helpId: 'sources.allow-on-nodes' },
    ],
  },

  servers: {
    title: 'Servers (remote agents)',
    summary:
      'Other servers that this panel runs services on. Each one runs the NineDeploy agent, and the panel manages it over the network. Operators only, in Advanced view.',
    sections: [
      {
        heading: 'Adding a server',
        steps: [
          'Easiest: press Add server and choose SSH Zero-Touch Onboarding. Enter the address and the SSH login, then press Start Automated Onboarding. The panel installs Docker and the agent for you.',
          'Without SSH: generate an enrolment token, run the auto-join command on the other server (in Compact both are under Other ways to add a server), then press Approve & Connect when it shows up here.',
          'The server appears in the list, and you can choose it when you deploy.',
        ],
      },
      {
        heading: 'Good to know',
        bullets: [
          'Agent traffic travels in sealed (authenticated-encrypted) envelopes by default; plaintext is refused unless an operator explicitly opts in for an old agent. Still prefer a LAN or VPN for node agents.',
          'The agent is the same program as the panel but updates separately. Keep it up to date: some features need a recent agent.',
          'An agent offers shells into containers, and host shells unless the node owner set NINEDEPLOY_AGENT_HOST_TERMINAL=off. The list says when an agent is too old for terminals (older than v0.15.0): update it.',
          'You can also create a server at Hetzner Cloud, DigitalOcean or Vultr from this page.',
        ],
        tip: "Test connectivity in the menu of its row (Classic layout: test) checks the connection. If it fails, look first at the firewall between the panel and the agent.",
      },
    ],
    related: [
      { label: 'Monitoring', helpId: 'monitoring' },
      { label: 'Settings · System (self-update)', helpId: 'settings.system' },
      { label: 'Terminal sessions', helpId: 'terminals' },
      { label: 'Nodes: agent, build server, Swarm', helpId: 'servers.multi-node' },
    ],
  },

  users: {
    title: 'Users',
    summary:
      'Every account on this panel. Operators add and delete accounts here, reset passwords and choose who else is an operator. What a person may do in a team is set in each workspace, not here.',
    sections: [
      {
        heading: 'What operators can do here',
        bullets: [
          'See every account, how many workspaces it is in, and whether it is an operator.',
          'Set a new password, which signs the person out everywhere, or generate a one-time reset link to send them yourself. For another operator it needs your own password first.',
          'Turn off two-factor for someone who lost both the authenticator app and the recovery codes. Be sure who is asking. It needs your own password, and your code when you use two-factor.',
          'Delete an account. Its sessions, API tokens and workspace memberships go with it; workspaces it owns pass to you.',
          'Create an account with Add user. It starts in no workspace: invite the person from the Workspaces page.',
        ],
      },
      {
        heading: 'How permissions actually work',
        body: [
          'There are two levels. An operator has full control of the whole panel and its servers; Make operator gives it, after asking for your password, and it is taken back in the same place. Everyone else can only do what their role in a workspace allows: owner, admin, member or viewer.',
        ],
        tip: 'Need to lock someone out quickly? If they are an operator, take that back first. Then remove them from their workspaces. Deleting the account does it all at once.',
      },
    ],
    related: [
      { label: 'Workspaces & roles', helpId: 'workspaces' },
      { label: 'Settings · Security (your account)', helpId: 'settings.security' },
    ],
  },

  about: {
    title: 'About',
    summary:
      'The version of this panel, what is new in it, whether an update is out, and links to the documentation and to the project on GitHub.',
    sections: [
      {
        heading: 'Using this page',
        bullets: [
          'Under Updates, see if you run the latest release. Check this before you report a problem.',
          "What's New lists the changes in the release you run. When a newer one is out, an operator can install it here with Update & Restart, or in Settings → System.",
          'Docs opens the documentation on GitHub.',
        ],
      },
    ],
    related: [
      { label: 'Settings · System (self-update)', helpId: 'settings.system' },
      { label: 'NineDeploy Help', helpId: 'general' },
    ],
  },
};
