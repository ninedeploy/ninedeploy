import type { HelpTopic } from '../types.js';

export const DATA_TOPICS: Record<string, HelpTopic> = {
  databases: {
    title: 'Databases',
    summary:
      'Databases NineDeploy installs and runs for you: PostgreSQL (with pgvector), MySQL/MariaDB, Redis/Valkey/KeyDB/Dragonfly, MongoDB, ClickHouse, Meilisearch and RabbitMQ.',
    sections: [
      {
        heading: 'Creating a database',
        steps: [
          'Press New database and pick an engine. In Compact, Create database then builds it at once; in the Simple view of Classic, Create Now does.',
          'Set a name and, if you want, a version, CPU and memory limits and a project. Compact keeps all but the name under More settings.',
          'Press Create database. NineDeploy generates the credentials and a volume for the data; you can look up the password later on the database\'s Overview tab.',
        ],
      },
      {
        heading: 'Attaching a database to a service',
        steps: [
          'Open the service\'s Environment tab and find Attached Databases.',
          'Select the database, give the variable a name, e.g. DATABASE_URL, and press Attach.',
          'On the next deploy the service receives the connection string as an environment variable — no manual copying of credentials.',
        ],
      },
      {
        heading: 'Web Studio',
        body: [
          'Operators can open Web Studio from a database\'s Overview tab to browse the data without installing a client: Adminer for PostgreSQL, MySQL and MariaDB, Redis Commander for the Redis-compatible engines.',
        ],
        tip: 'Click a database\'s name to open its own page, with its backups, logs, topology and settings. In Compact its ••• button in the list takes a backup, copies its address or deletes it.',
      },
    ],
    related: [
      { label: 'Database detail page', helpId: 'database.overview' },
      { label: 'Backups', helpId: 'backups' },
      { label: 'Service · Environment', helpId: 'service.environment' },
      { label: 'Databases on nodes', helpId: 'database.on-nodes' },
    ],
  },

  volumes: {
    title: 'Volumes',
    summary:
      'The Docker volumes NineDeploy manages on a server: who uses them, how big they are, and actions to browse, back up and restore the data inside. For operators.',
    sections: [
      {
        heading: 'Browsing and attaching',
        bullets: [
          'Each row shows the volume, its size and the service or database that uses it.',
          'The built-in browser can open, edit, upload and delete files; volumes are attached to a service on that service\'s Volumes tab.',
          'Volumes under Left behind (Classic layout: Retained) belonged to something that was deleted. Deleting a database keeps its volume here, so remove it only when you no longer need the data.',
        ],
      },
      {
        heading: 'Snapshots',
        steps: [
          'Open a volume\'s snapshots and press Backup now; a label is optional. The snapshot is also listed on the Backups page.',
          'Press Restore on a snapshot to roll the volume back (this overwrites the current contents).',
          'Download a snapshot to keep a copy elsewhere. The downloaded file is not encrypted.',
        ],
        tip: 'Stop the service or database that uses the volume before a restore; it is refused while one is running.',
      },
    ],
    related: [
      { label: 'Service · Volumes tab', helpId: 'service.volumes' },
      { label: 'Backups', helpId: 'backups' },
      { label: 'Volumes on nodes', helpId: 'volumes.on-nodes' },
    ],
  },

  backups: {
    title: 'Backups',
    summary:
      'All backups in one list, and the S3-compatible off-site destinations they are copied to. Each database is backed up daily unless you change its schedule.',
    sections: [
      {
        heading: 'Destinations (operators)',
        steps: [
          'Press Add storage (Classic layout: Add destination) and enter the endpoint, bucket and keys of an S3-compatible store (Cloudflare R2, AWS S3, MinIO, Wasabi, …).',
          'Press Save destination. It is active at once, so test its connection from its menu (Classic layout: test) to check that the bucket and keys work.',
          'New database and volume backups are now uploaded automatically. The menu also pauses a destination (Classic layout: click active).',
        ],
      },
      {
        heading: 'Restoring',
        steps: [
          'Find the backup in this list, or on the database\'s own Backups tab.',
          'Press Restore to put a database back to that point — this overwrites live data. Volume snapshots are restored from the Volumes page.',
          'Or download the file and keep it elsewhere. The download is not encrypted.',
        ],
      },
      {
        heading: 'Scheduling & retention',
        bullets: [
          'Databases are backed up daily by default, and the newest 7 scheduled backups of each are kept.',
          'Schedules and retention are adjusted per database on its Backups tab.',
        ],
        tip: 'Backups are encrypted with AES-256-GCM before they leave the server, so the bucket only ever holds encrypted files.',
      },
    ],
    related: [
      { label: 'Database · Backups tab', helpId: 'database.backups' },
      { label: 'Volumes', helpId: 'volumes' },
      { label: 'Databases', helpId: 'databases' },
    ],
  },
};
