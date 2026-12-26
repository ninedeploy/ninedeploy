import type { HelpTopic } from '../types.js';

/** Help topics for the 7 tabs of a single database (/databases/:id?tab=…). */
export const DATABASE_TAB_TOPICS: Record<string, HelpTopic> = {
  'database.overview': {
    title: 'Database · Overview',
    summary:
      'The first tab of a database: how to connect to it, its live CPU and memory use, and the services attached to it.',
    sections: [
      {
        heading: 'Reading this tab',
        bullets: [
          'The header shows the engine, version and status, with Backup now beside it. Restart, Stop, the shell and the client are under the ••• button; the Classic layout shows them as buttons.',
          'Connect to it lists the address, username and database name (Connection Details in Classic). The password is covered; database admins can show or copy it at any time.',
          'The current CPU and memory use is shown while the database runs.',
          'Services that use it lists the services that receive the connection string as an environment variable (Linked Applications in Classic).',
        ],
      },
      {
        heading: 'Common actions',
        bullets: [
          'Launch Web Studio (operators) opens a web page for browsing the data. It works for PostgreSQL, MySQL, MariaDB and the Redis-compatible engines.',
          'To attach a service, open that service\'s Environment tab.',
          'Go to Backups for snapshots, restores and the backup schedule.',
          'Operators: the shell is a terminal in the database container; the client, where the engine has one, is the engine\'s own client with the stored credentials.',
        ],
        tip: 'Deleting a database also deletes its backups, off-site copies included. Only the data volume is kept, so download a backup first.',
      },
    ],
    related: [
      { label: 'Database · Backups', helpId: 'database.backups' },
      { label: 'Backups centre', helpId: 'backups' },
      { label: 'Databases list', helpId: 'databases' },
      { label: 'Terminal sessions', helpId: 'terminals' },
    ],
  },

  'database.topology': {
    title: 'Database · Topology',
    summary:
      'A diagram of this database: the engine, its data volume, its backups and every service attached to it.',
    sections: [
      {
        heading: 'Using the diagram',
        bullets: [
          'Every attached service has a line to the database, so you can see which apps a stop or a restore will affect. Click a service to open it.',
          'The storage box names the Docker volume that holds the data; the Backups box shows how many backups there are.',
        ],
      },
    ],
    related: [
      { label: 'Instance topology', helpId: 'topology' },
      { label: 'Volumes', helpId: 'volumes' },
    ],
  },

  'database.manifest': {
    title: 'Database · Manifest & Inspect',
    summary:
      'What the database container is really running with: image, environment variables, volume mounts, networks and resource limits. Read-only, and for operators.',
    sections: [
      {
        heading: 'When to look here',
        bullets: [
          'To confirm which image and version tag is running after an upgrade.',
          'To see the environment variables, mounts and networks the panel gave the container.',
          'To check which CPU and memory limits are in effect.',
        ],
        tip: 'The environment variables include the database password in plain text, so take care when you copy or share this page. A stopped database has no container, so there is nothing to show.',
      },
    ],
    related: [
      { label: 'Database · Overview', helpId: 'database.overview' },
      { label: 'Database · Backups', helpId: 'database.backups' },
    ],
  },

  'database.files': {
    title: 'Database · Files',
    summary:
      'A file browser inside the running database container, for operators. It can also edit and delete, so treat the data directory as read-only.',
    sections: [
      {
        heading: 'Safe usage',
        bullets: [
          'Reading configuration (my.cnf, postgresql.conf, mongod.conf, …) is the main use case.',
          'Do not edit or delete files inside the engine\'s data directory while it is running — corruption is the likely result.',
          'Changes outside the data volume are lost when the container is recreated, for example after a stop or new resource limits.',
        ],
        tip: 'Want to look at the data itself? Operators can launch Web Studio from the Overview tab, where the engine supports it.',
      },
    ],
    related: [
      { label: 'Database · Overview', helpId: 'database.overview' },
      { label: 'Volumes browser', helpId: 'volumes' },
    ],
  },

  'database.backups': {
    title: 'Database · Backups',
    summary:
      'Everything about this database\'s backups: take one now, set the schedule, restore, check, download, or import a dump. Most actions need the admin role on the database.',
    sections: [
      {
        heading: 'Taking a snapshot',
        steps: [
          'Press Backup now at the top of the page. The database must be running.',
          'The backup appears under Database Snapshots with its status, size and creation time.',
          'If an off-site destination is active, the backup is copied there too. Operators add destinations on the Backups page.',
        ],
      },
      {
        heading: 'Restoring',
        steps: [
          'Pick a backup under Database Snapshots.',
          'Press Restore and confirm. The current data is replaced with the backup, and connected apps may be interrupted.',
          'Or choose Download dump file in the backup\'s menu (in Classic, the download button) to keep a copy yourself. The downloaded file is not encrypted, so store it safely.',
        ],
      },
      {
        heading: 'Schedule & retention',
        bullets: [
          'Without a saved schedule the database is backed up daily and the newest 7 scheduled dumps are kept.',
          'Change schedule, on the Backup schedule card, sets this database\'s own cron (daily, every 6 hours, weekly or custom, in server time), how many dumps to keep locally and off-site, and where the off-site copy goes — or turns scheduled backups off.',
          'Back up busy production databases more often, and keep enough dumps to reach a point before a problem you notice late.',
          'Retention never removes the newest good backup, and manual snapshots are never pruned by the schedule.',
        ],
        tip: 'Rolling back a deploy restores your code, not your data. To undo a data mistake, restore a backup.',
      },
      {
        heading: 'More protection',
        bullets: [
          'Both are in a backup\'s menu (buttons in Classic). The check tests that the file is readable. Verify restore restores it into a separate, isolated container and runs a query you choose; the live database is not touched.',
          'Point-in-time recovery (PostgreSQL) keeps every change, so you can recover to a chosen moment into a new database.',
          'Standby replica (PostgreSQL, Redis, Valkey) keeps a second copy that can take over.',
          'What you have not turned on is under More ways to protect it; Classic shows every card.',
        ],
      },
    ],
    related: [
      { label: 'Importing a dump', helpId: 'database.import' },
      { label: 'Backups centre (destinations)', helpId: 'backups' },
      { label: 'Database · Overview', helpId: 'database.overview' },
    ],
  },

  'database.logs': {
    title: 'Database · Logs',
    summary:
      'The latest log lines of the database container, refreshed every few seconds. Useful when the engine does not start or refuses connections.',
    sections: [
      {
        heading: 'Reading engine logs',
        bullets: [
          'Choose how many lines to show, from 50 to 500. Copy logs copies what you see. A stopped database shows no logs.',
          '"Too many connections" means apps open more connections than the engine allows. On PostgreSQL, PgBouncer in the Settings tab can help.',
          'The startup lines show whether the engine came up cleanly after a restart, an upgrade or a restore.',
        ],
      },
    ],
    related: [
      { label: 'Database · Settings', helpId: 'database.settings' },
      { label: 'Database · Overview', helpId: 'database.overview' },
    ],
  },

  'database.settings': {
    title: 'Database · Settings',
    summary:
      'Resource limits, access from outside the panel, version upgrades and deletion. The Compact layout keeps them in closed groups whose line says what is set.',
    sections: [
      {
        heading: 'What you can change',
        bullets: [
          'Resource Allocations: CPU and memory limits. Save resource limits applies them at once, which briefly restarts a running database.',
          'Tunnel from your machine: a command that opens this database on your own computer without exposing it to the internet. Not shown for databases on a node.',
          'Public access: opens the database on a server port for the addresses you allow.',
          'PgBouncer connection pooling (PostgreSQL): helps apps that open many short connections.',
          'Major version upgrade (PostgreSQL, MySQL, MariaDB, MongoDB): the database stops while its data moves to the new version. The old volume is kept until you finalize.',
        ],
      },
      {
        heading: 'Deleting',
        bullets: [
          'Delete database, in the Danger Zone, removes the database and all its backups, off-site copies included.',
          'The data volume is kept. An operator can re-attach it when creating a new database.',
          'While services are attached, deletion is refused unless you tick Force delete even if services are attached.',
        ],
        tip: 'Before deleting, download a backup and note which services are attached: they lose the connection variable (such as DATABASE_URL) on their next deploy.',
      },
    ],
    related: [
      { label: 'Public access', helpId: 'database.public-access' },
      { label: 'Database · Backups', helpId: 'database.backups' },
      { label: 'Database · Overview', helpId: 'database.overview' },
    ],
  },

  'database.public-access': {
    title: 'Database · Public access',
    summary:
      'Expose this database on one host port for clients outside the panel, through a small Traefik sidecar that only admits the addresses on its allow-list.',
    sections: [
      {
        heading: 'Turning it on (operators)',
        steps: [
          'Open the Settings tab and switch on Public access.',
          'Enter a free Public port between 1024 and 65535 — not one the panel or a service already uses.',
          'Under Allowed sources, list the client addresses or CIDR ranges that may connect. At least one is required; an empty list never means everyone, and a /0 range is refused.',
          'Choose the TLS mode, then press Enable. The sidecar starts at once; the card shows its status and any error.',
        ],
      },
      {
        heading: 'TLS',
        bullets: [
          'None (passthrough) passes the connection straight through. It is the only choice for databases on a node and for MySQL and MariaDB, which negotiate their own TLS.',
          'Terminate at the sidecar makes the sidecar handle TLS, with an uploaded certificate covering the TLS hostname, or Traefik’s default self-signed certificate (sslmode=require works, verify-full does not).',
        ],
      },
      {
        heading: 'Security',
        bullets: [
          'The connection uses the database’s ROOT credentials. Create a limited user for outside clients.',
          'Keep the allow-list narrow. The card warns about very broad ranges (shorter than /16 IPv4 or /48 IPv6) and about private ranges, because Docker’s userland proxy can rewrite the client address to the bridge gateway.',
          'Database admins can read the settings; only instance operators can change them.',
          'ClickHouse and Meilisearch are HTTP engines and are reached through a domain instead; RabbitMQ is not supported yet.',
        ],
        tip: 'To close it, switch Public access off and press Disable public access. The settings are kept, so it can be turned back on later.',
      },
    ],
    related: [
      { label: 'Database · Settings', helpId: 'database.settings' },
      { label: 'Database · Overview', helpId: 'database.overview' },
    ],
  },

  'database.import': {
    title: 'Database · Importing a dump',
    summary:
      'Load an existing dump into this database from your computer or, for operators, from a backup destination. The upload can be resumed, and a safety backup is taken first.',
    sections: [
      {
        heading: 'Accepted files',
        bullets: [
          'PostgreSQL: a pg_dump custom-format archive (-Fc) or plain SQL, optionally gzipped. Tar and directory formats are refused.',
          'MySQL / MariaDB: a plain SQL dump, optionally gzipped.',
          'MongoDB: a mongodump --archive file, optionally gzipped.',
          'Redis / Valkey / KeyDB / Dragonfly: an RDB snapshot. It replaces the whole dataset, so you must confirm that first.',
          'ClickHouse, Meilisearch and RabbitMQ have no dump import.',
        ],
      },
      {
        heading: 'Importing',
        steps: [
          'Open the Backups tab and choose the options that apply to the engine. The database must be running, and you need the admin role on it.',
          'Pick the dump file and press Upload and import. Progress is shown during the upload.',
          'If the upload is interrupted, press Resume on it in Recent imports and choose the same file again; only the missing part is sent.',
          'Operators can instead choose a backup destination, list its objects and press Import object.',
        ],
      },
      {
        heading: 'Safety and results',
        bullets: [
          'A pre-import safety backup is taken first and listed with the snapshots; restore it to undo the import. Only operators can skip it here.',
          '“Completed with warnings” means the import changed credentials the panel holds — restore the safety backup if apps can no longer connect.',
          'Uploads left idle for 24 hours expire; an import can be cancelled while it is uploading or pending.',
        ],
      },
    ],
    related: [
      { label: 'Database · Backups', helpId: 'database.backups' },
      { label: 'Backups centre (destinations)', helpId: 'backups' },
    ],
  },
};
