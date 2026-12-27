import type { HelpTopic } from '../types.js';

export const DEPLOY_TOPICS: Record<string, HelpTopic> = {
  dashboard: {
    title: 'Dashboard',
    summary:
      'The landing page: how your services are doing, the latest deployments and, for operators, the load of the server. The fastest place to answer "is everything healthy?"',
    sections: [
      {
        heading: 'What you see here',
        bullets: [
          'The picture is your server as a container yard. Each container is a service and each tank a database: green is running, red needs a look, a container on a crane is being deployed, blue is asleep and grey is stopped. A taller stack uses more memory. Small lights run from the gate to the services that have a domain, and from a service to its databases. They show the connection, not live traffic. Click a name to open it.',
          'The box at the top starts a deploy: type a repository address, an image or the name of an app.',
          'In the Classic layout you see tiles instead of the picture. Service Health — one tile per service: healthy, unhealthy, asleep, on node (it runs on another server, so the panel does not probe it), or a state such as idle, deploying, stopped or error.',
          'CPU, memory and disk of the panel server (operators only).',
          'Classic only, Recent Activity — the latest deployments with their status and time. Click a name to open the service.',
          'Classic only, shortcuts: Deploy New Service, Managed Databases, Live Telemetry and, for operators, Cluster Nodes.',
        ],
      },
      {
        heading: 'Typical next steps',
        steps: [
          'Look at what is red first: open the service and check its Deploys tab.',
          'Use ⌘K / Ctrl+K to jump to a service, a database or most pages by name.',
          'Operators: follow the "Getting started" card until its steps are done. You can hide it; a link on this page brings it back.',
        ],
      },
      {
        heading: 'Live events',
        body: [
          'The dashboard numbers refresh on a polling interval. To see audit events (deploys, deletes, logins) as they happen, click the pulse icon at the top right: it opens the Events drawer. Operators see every event, everyone else only their own.',
        ],
        tip: 'Memory always high? Set CPU/memory limits on the service (Service → Settings) and check the Monitoring page for history.',
      },
    ],
    related: [
      { label: 'Services list', helpId: 'services' },
      { label: 'Monitoring & metrics', helpId: 'monitoring' },
      { label: 'Audit ledger (Activity)', helpId: 'activity' },
    ],
  },

  new: {
    title: 'New resource',
    summary:
      'The one place to start anything: deploy an application, start a managed database or install a ready-made app. Paste what you have into the box; the panel reads it and asks only for what it cannot know.',
    sections: [
      {
        heading: 'Deploying with the box',
        steps: [
          'Paste a repository address (github.com/you/app), an image name (nginx:1.27) or a whole Compose file. A command copied from a README, such as docker pull or git clone, works too.',
          'Check the name and the port: the port has to be the one your app listens on. A repository is read for you, and the values its example .env file names are laid out to fill in.',
          'Press Deploy. The same page shows each step, and ends with a button that opens your app or with the reason it stopped. You can leave the page; the deploy goes on.',
          'After a failure, "Change and try again" brings your answers back and corrects the same service.',
        ],
        tip: 'Need a server, limits, a volume or another build pack? "Show every setting" opens the full wizard with what you already typed. The Classic layout has cards and the wizard only.',
      },
      {
        heading: 'Which one do I need?',
        bullets: [
          'Your code is in a Git repository — Git repository. A public one needs nothing else; a private one needs a token or deploy key saved on the Sources page, and only an operator can use it for a service.',
          'You already have an image — Docker image, from Docker Hub, GHCR or a private registry.',
          'Your repository has a Dockerfile — Dockerfile.',
          'You have no Git repository — Upload source, with a .zip or .tar.gz of the project folder.',
          'It is only HTML, CSS and JavaScript after the build — Static site.',
          'You have a docker-compose.yml — Docker Compose (operators only).',
          'You want WordPress, n8n or a similar ready app — One-click apps, or the Hub for the whole catalog.',
          'You need a database — the Databases cards, one per engine.',
          'Operators also see GitHub App (private repositories that deploy on every push) and PM2 process (a Node.js app directly on the server, without a container).',
        ],
      },
      {
        heading: 'With a card and the wizard',
        steps: [
          'Type a name in the box to narrow the list. In the Classic layout the / key jumps to it.',
          'Pick a card and fill in the wizard. The defaults suit most apps; the port has to be the one your app listens on.',
          "Press Deploy (or Quick Deploy in Classic), and follow the build log on the service's Deploys tab.",
          "Add a domain on the service's Domains tab once it runs.",
        ],
        tip: 'Coming from another panel? "Review migration plan" opens the JSON plan saved by the NineDeploy CLI and shows what it would bring over. Nothing is created until an operator presses "Prepare resources" and confirms.',
      },
    ],
    related: [
      { label: 'One-click templates (Hub)', helpId: 'hub' },
      { label: 'Managed databases', helpId: 'databases' },
      { label: 'Git sources & webhooks', helpId: 'sources' },
      { label: 'Service · Deploys', helpId: 'service.deploys' },
    ],
  },

  deploys: {
    title: 'Queue',
    summary:
      'Every deploy that is running or waiting right now, across all the services you can see. The page refreshes itself; finished deploys leave it and stay in the history of their service.',
    sections: [
      {
        heading: 'What the statuses mean',
        bullets: [
          'Queued — waiting for its turn. Deploys of one service run one after another, so "queue #2 of 3" counts within that service. A deploy freeze also holds deploys here.',
          'Building — the image is being built or pulled, then the new version starts and its health is checked. Until it passes, visitors still get the old version.',
          'Deploying — the new version passed its check, and traffic is being moved to it.',
          'Waiting for CI — the service waits for the checks of the commit to succeed first.',
        ],
      },
      {
        heading: 'Approving a deploy',
        body: [
          'Deploys into a lane that requires approval appear at the top as "Waiting for approval". A workspace admin approves or rejects them there; everyone else sees that a workspace admin decides.',
        ],
      },
      {
        heading: 'Stopping one',
        steps: [
          'Press Cancel on its row. A build or a health check stops at once; a deploy that is already moving traffic stops at its next step.',
          'The version that was already running keeps serving. A PM2 process is the exception: it stops before the new one starts.',
          'Open the service to see the log of what had run so far.',
        ],
        tip: 'Does nothing move? Operators find a deploy that is still unfinished after 6 hours on the Doctor page, and can cancel it there.',
      },
    ],
    related: [
      { label: 'Service · Deploys', helpId: 'service.deploys' },
      { label: 'Doctor', helpId: 'doctor' },
      { label: 'Settings · Deploy freeze', helpId: 'settings.deploy-freeze' },
    ],
  },

  hub: {
    title: 'Hub — 1-Click Templates',
    summary:
      'The template gallery: a curated registry of popular open-source apps that NineDeploy can stand up in a single confirmation — image, port, env scaffolding and database wiring already figured out.',
    sections: [
      {
        heading: 'Deploying a template',
        steps: [
          'Search or filter the gallery, then open a template card to review what will run.',
          'Press "Configure & deploy" and check the suggested service name and settings.',
          'Hit Deploy. NineDeploy pulls the image, creates the service and boots it like any other release.',
          'Open the new service to attach a domain or change env vars. If automatic URLs are on (Settings → Security), it gets a URL by itself.',
        ],
        bullets: [
          '"verified" templates have passed NineDeploy\'s own start test; "community" ones have not, so check their image and settings first.',
          'Only an operator can deploy a template that uses the Docker socket or installs a Compose stack.',
          'The Extension Marketplace tab is something else: there, operators install plugins for the panel itself.',
        ],
      },
      {
        heading: 'Templates that need a database',
        body: [
          'A template that needs a database says so. When you deploy it, NineDeploy creates a managed database just for it (Postgres, MySQL, Redis, Mongo, …), waits until it is ready, and gives the service its connection details as environment variables. You find it on the Databases page afterwards.',
        ],
      },
      {
        heading: 'Custom registries',
        body: [
          'The built-in registry ships with the panel. Operators can point NineDeploy at a custom one (Settings → Security → Template registry source); a remote registry is read again every 6 hours.',
        ],
        tip: 'Everything a template creates is a normal service — you can edit its env, domains, volumes and build config afterwards like anything else.',
      },
    ],
    related: [
      { label: 'Services list', helpId: 'services' },
      { label: 'Managed databases', helpId: 'databases' },
      { label: 'Manifest Creator', helpId: 'manifest-creator' },
    ],
  },

  'manifest-creator': {
    title: 'Manifest Creator',
    summary:
      'A guided editor for the .ninedeploy manifest — the file that describes how a repository is built, run, exposed and resourced. Generate a correct manifest here, then commit it to the repo root so every service using that repo starts from the same settings.',
    sections: [
      {
        heading: 'How to use it',
        steps: [
          'Start from one of the presets (Node, Next.js, FastAPI, Django, Go, Rust, Rails, Laravel, Java, monorepo, worker, API + database) or blank.',
          'Open only the parts the app needs. A closed line says what is set in it, and the file beside them changes as you type. The Classic layout has the parts in a sidebar and the file behind Preview.',
          'Already have a .ninedeploy file? Open it from the ⋯ menu (Import in the Classic layout) — it is validated with the same schema the deploy pipeline uses and loaded into the form.',
          'Every change can be undone with the arrows, and the draft survives page reloads.',
          'Use the live validation banner and the secret-scan feedback to catch mistakes before committing.',
          'Copy or download the YAML and commit it as .ninedeploy in the repository root.',
        ],
      },
      {
        heading: 'What the manifest controls',
        bullets: [
          'The runtime and its version; the install, build and start commands, or the path of a Dockerfile.',
          'The names of the environment variables the app needs, and a managed database to connect. Values and secrets never go in the file.',
          'Domains, with the www redirect, response headers, an IP allow-list and rate limits.',
          'Port, health check path, restart policy, CPU and memory limits, and replicas.',
          'Watch paths for auto-deploys, PR preview settings, alert rules and notifications.',
          'Not from the file: hooks, static site serving and network settings. The Compact layout shows them only when a file you open already has them; a deploy ignores them and says so in its log. Set them in the panel.',
        ],
      },
      {
        heading: 'Where it takes effect',
        body: [
          'Services read the manifest from the repository on their next deploy. For build and run settings, a value set in the panel wins and the manifest fills in the rest; the deploy log says what it applied. The service\'s "Manifest & Traefik" tab shows the result: the compose file, the Traefik labels and the Docker details of the running container.',
        ],
        tip: 'A manifest is optional — services configured purely through the UI keep working; the manifest just makes the setup reproducible in the repo.',
      },
    ],
    related: [
      { label: 'Service · Manifest & Traefik tab', helpId: 'service.manifest' },
      { label: 'Service · Deploys', helpId: 'service.deploys' },
    ],
  },

  services: {
    title: 'Services',
    summary:
      'The inventory of every service this panel manages, across all workspaces and projects you can see — with live status, tags and quick actions. This is where new services are created.',
    sections: [
      {
        heading: 'Creating a service',
        steps: [
          'Press New service and pick the source: a Git repository or a container image. A public repository needs no credential; a private one needs one from the Sources page, and only an operator can use it.',
          'For Git: choose the repository and branch. The panel looks for the framework and suggests the settings; change the build pack if it guesses wrong.',
          'Press Deploy. In Compact everything is on one page, and the closed parts say what is set. In Classic, press Quick Deploy or go through the steps. The first deploy builds the image and starts the service.',
        ],
      },
      {
        heading: 'Filtering the list',
        body: [
          'The Workspace, Project and Label filters in the top bar narrow the list. Within one filter, a service has to match any of your choices; across filters, all of them. This browser remembers the selection.',
          'The page itself has a search box, a lane list and a choice of running, stopped or errored services. In Compact a service\'s ••• button stops or starts it and opens its logs.',
        ],
      },
      {
        heading: 'Status meanings',
        bullets: [
          'idle — created but not running yet: never deployed, or its first deploy was cancelled.',
          'deploying — a deploy is in progress. A Docker service normally keeps serving its old version meanwhile.',
          'running — the service is up. After a failed deploy it stays "running" when the old version is still healthy; the failure shows on the Deploys tab.',
          'asleep — it had no visitors for a while and was put to sleep; the next request wakes it.',
          'stopped — it was stopped; the start button brings it back.',
          'error — the last deploy or start failed, and the panel found no healthy older version to fall back on.',
          'deleting — teardown in progress.',
        ],
        tip: 'A service that stays "deploying" for long is usually building or waiting on the health check — open its Deploys tab for the log, and check the health path in Settings.',
      },
    ],
    related: [
      { label: 'Service · Deploys tab', helpId: 'service.deploys' },
      { label: 'Git sources & webhooks', helpId: 'sources' },
      { label: 'Templates (Hub)', helpId: 'hub' },
    ],
  },

  'settings.deploy-freeze': {
    title: 'Settings · Deploy freeze',
    summary:
      'Hold deploys during a release week, an incident or a holiday: the whole instance, a workspace, a project or an environment, with a reason and an optional end.',
    sections: [
      {
        heading: 'What a freeze does',
        bullets: [
          'Every deploy it covers waits in the queue, whatever started it: the UI, the API, a git push, a deploy hook, a schedule, an image poll or a rollback.',
          'The deploy log of a held deploy says which freeze holds it and why.',
          'When the freeze ends or is lifted, the held deploys start. Nothing is dropped.',
          'A workspace freeze also covers the services in its environments; a PR preview is covered through its parent service.',
        ],
        tip: 'To roll back during a freeze, lift it first: rollbacks are held too.',
      },
    ],
    related: [{ label: 'Service · Deploys tab', helpId: 'service.deploys' }],
  },

  'settings.gitops': {
    title: 'Settings · GitOps',
    summary:
      'The instance as one YAML file in a repository: projects, their services (with build settings, volumes and secret references), domains, databases and project grants. The panel shows what differs from the file, alerts when that changes, plans an apply step by step, and applies the file on request.',
    sections: [
      {
        heading: 'The file',
        bullets: [
          'version: "1", then projects, each with slug, name, an optional workspace slug and description, services (slug, name, type, image or repoUrl and branch, port, domains, and the databases whose connection strings the service gets), databases (slug, engine, and optionally version, node and extensions) and grants (email and role).',
          'A database is created by the file with the engine, version, node and extensions it names, and started; a database that exists keeps them. Its password stays in the panel.',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal secret reference in the help text, not a template
          'A service can also carry volumeMount (where its own data volume is mounted), build (the settings that differ from a build that was never set; a key you leave out is not managed), volumes (a volume of its own by a label, or an existing managed volume by its name, each at a path) and secrets (environment variables whose whole value is a secret reference, such as ${{vault:path#field}}, resolved at the deploy).',
          'Fields you leave out are not managed. Secrets never belong in it: a file that looks like it holds one is refused, and so is a variable that carries anything but one reference.',
          'Export the panel as the file to start, or to write edits made in the panel back: commit the downloaded file.',
        ],
      },
      {
        heading: 'Drift and applying',
        bullets: [
          'Each difference is in the file only, in the panel only, or different. The panel reads the file on the interval you set while Scheduled checks is on, or when you press Check now.',
          'On a scheduled check, a new difference or a file that cannot be read is audited as alert.gitops_drift or alert.gitops_failed, which notifies the channels that receive alerts.',
          'Plan the apply lists each step applying would run, and the steps known in advance to be refused with their reason; nothing runs.',
          'Apply the file reads it again, then creates and updates through the ordinary API with your rights, so every check still applies. It never deletes: what is in the panel only stays until you remove it.',
          "A build setting takes effect at the service's next deploy. Attaching a volume queues a deploy of the service; the volume is made first when the file names a label.",
        ],
      },
    ],
  },

  'settings.image-scanning': {
    title: 'Settings · Image scanning',
    summary:
      'Trivy looks for known vulnerabilities in the images you deploy before they get traffic, and rescans running images on a schedule. Off by default.',
    sections: [
      {
        heading: 'How it works',
        bullets: [
          'On the panel host, Trivy runs in a throwaway container and reads the image from docker save; it never gets the Docker socket. Its vulnerability database is kept in the ninedeploy-trivy-cache volume.',
          'Each service shows its latest scan on its Deploys tab: counts by severity and the findings, most severe first.',
          'Running images are rescanned on the interval you set (default every 24 hours). New fixable critical findings are audited as image_scan.critical, which notifies the channels that receive audit events.',
          'Compose stacks on the panel host are scanned at a deploy, before the running stack is replaced, on the schedule and on request: every distinct image of the stack, merged into one result whose findings name the compose services. The deploy gate applies to them too.',
          'Docker services on nodes are scanned by their node agent (0.18.7 or newer, capability image.scan) on the schedule and on request. The node owner can turn it off with NINEDEPLOY_AGENT_IMAGE_SCAN=off. A docker deploy on a node is scanned by its agent before it gets traffic, under the same gate; a node that cannot scan records why and does not block the deploy.',
          'A Swarm service is scanned on the panel host on the schedule and on request, without a deploy gate, when the image it runs is there. If it is not, the scan result says so.',
        ],
      },
      {
        heading: 'The deploy gate',
        bullets: [
          'Report only: scans never block.',
          'Block critical findings, or Block critical and high findings: a deploy whose new image has such findings fails before it gets traffic, and the previous release keeps serving.',
          'By default the gate counts only findings with a fixed version available, since a base image often carries CVEs that cannot be fixed.',
          'A scan that cannot run, for example with no network to update the database, never blocks a deploy; the deploy log says so. The exception is a Compose deploy whose images cannot be listed or are not on the host: a blocking gate stops it.',
        ],
      },
    ],
    related: [{ label: 'Service · Deploys tab', helpId: 'service.deploys' }],
  },
};
