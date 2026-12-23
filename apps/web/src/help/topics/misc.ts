import type { HelpTopic } from '../types.js';

export const MISC_TOPICS: Record<string, HelpTopic> = {
  general: {
    title: 'NineDeploy Help',
    summary:
      'NineDeploy is a self-hosted deployment panel: it builds your Git repositories or container images, ships them as zero-downtime blue-green Docker releases behind Traefik, and manages the databases, domains, backups, cron jobs and team access around them. This panel shows help for exactly where you are — press ? anywhere to reopen it.',
    sections: [
      {
        heading: 'Core concepts',
        bullets: [
          'Service — one deployable app. Its type is docker (containers), pm2 (host Node processes) or compose (docker compose stacks).',
          'Deployment — one build + release run. Rollback starts an earlier one again: the recorded image when it is still available, otherwise the same commit or image.',
          'Blue-green release — the new container boots alongside the old one and only receives traffic after passing its health check, so a failed release leaves the running version alone. PM2 processes, and containers that publish a host port, stop the old version first.',
          'Workspace / Project / Label — three independent, optional tagging dimensions on a service. Workspaces also carry team members and roles.',
          'Hub — the one-click template gallery for common open-source apps.',
          "Traefik — the entry point for web traffic. Domains route through it (each node runs its own); TLS certificates are issued automatically once a Let's Encrypt email is set.",
        ],
      },
      {
        heading: 'Where things live',
        bullets: [
          'Deploy group: New (every way to start something, with the Hub inside), Manifest Creator, Dashboard, Services, Queue.',
          'Organize group: Workspaces, Projects, Labels.',
          'Data group: Databases, Backups, and Volumes for operators.',
          'Network group: Domains, Traefik, Tunnels, Topology. The Docker networks open from the Topology page.',
          'System group: Monitoring, Settings, About (plus Activity, Doctor, Docker, Sources, Servers, Terminals and Users for instance operators). Docker, Servers, Tunnels and the Docker networks only appear in the Advanced View.',
        ],
      },
      {
        heading: 'Getting started',
        steps: [
          'Sign in. Operators see a "Getting started" card on the Dashboard; follow its steps.',
          'For private repositories, an operator adds a Git credential on the Sources page (personal access token or SSH deploy key). A template, a public image or a public repository needs none.',
          'Press New in the top bar, pick what you want to run, and hit Deploy.',
          "Attach a domain on the service's Domains tab and a managed database from the Databases page as needed.",
        ],
      },
      {
        heading: 'Getting unstuck',
        body: [
          'The docs/ folder inside your NineDeploy installation holds the full guides: manifest reference, private-repo walkthrough, Traefik ingress, databases & backups, RBAC, security/SSO and a symptom-based troubleshooting guide.',
          'The About page shows your version, whether a newer one is out, and a link to the guides. Operators choose the update channel under Settings → System; their Activity page is the full audit ledger of everything that happened.',
        ],
        tip: 'Press ? (or F1) on any page to reopen this help panel. The magnifier (⌘K / Ctrl+K) jumps to a service, a database or most pages by name.',
      },
    ],
    related: [
      { label: 'Dashboard', helpId: 'dashboard' },
      { label: 'Deploying your first app (Services)', helpId: 'services' },
      { label: 'One-click templates (Hub)', helpId: 'hub' },
      { label: 'Git sources & webhooks', helpId: 'sources' },
    ],
  },
};
