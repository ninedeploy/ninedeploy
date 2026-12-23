import type { HelpTopic } from '../types.js';

export const ORGANIZE_TOPICS: Record<string, HelpTopic> = {
  workspaces: {
    title: 'Workspaces',
    summary:
      'A workspace is a team and the projects and services it works on. What each person can do there depends on their role in that workspace.',
    sections: [
      {
        heading: 'Roles inside a workspace',
        bullets: [
          'owner — full control: everything an admin can do, plus transfer or delete the workspace.',
          'admin — day-to-day administration: manage members, projects and services, and see database passwords.',
          'member — operate services: deploy, change env, attach domains.',
          'viewer — read-only visibility into the workspace\'s services.',
        ],
      },
      {
        heading: 'Inviting people',
        steps: [
          'Open the workspace, press Invite Member, enter an email address and choose a role.',
          'Copy the accept link and send it to them. It is also emailed if an email channel is set up.',
          'They sign in with the invited address and accept. Someone without an account needs one first; an operator can create it on the Users page.',
        ],
      },
      {
        heading: 'Operators',
        body: [
          'An operator looks after the whole server. The flag is granted on the Users page, by operators only — being a workspace owner or admin does NOT make you one. Operators also get the server-wide pages: Volumes, Activity, Doctor, Docker, Sources, Servers, Terminals and Users.',
        ],
        tip: 'Use the workspace filter in the top bar to narrow the Services list to one workspace.',
      },
    ],
    related: [
      { label: 'Users (instance administration)', helpId: 'users' },
      { label: 'Projects', helpId: 'projects' },
      { label: 'Project & environment access', helpId: 'access-grants' },
    ],
  },

  projects: {
    title: 'Projects',
    summary:
      'Projects group related services and databases (per product, per environment, per customer) and can share environment variables between them.',
    sections: [
      {
        heading: 'Using projects',
        bullets: [
          'Create a project, then add services to it from the Tags card in each service\'s Settings tab. A service can be in several projects; a database is in at most one.',
          'The filters in the top bar narrow the Services list. Workspace, project and label filters must all match; within one filter, any of the chosen items is enough.',
          'Shared variables on a project go to every service in it, at that service\'s next deploy.',
          'Private network lets the services of a project reach each other by name. Each one joins at its next deploy.',
        ],
        tip: 'A common pattern: workspace = team or tenant, project = product or stage (staging/production), labels = free-form attributes like "beta" or "customer-facing".',
      },
    ],
    related: [
      { label: 'Labels', helpId: 'labels' },
      { label: 'Workspaces', helpId: 'workspaces' },
      { label: 'Service · Environment', helpId: 'service.environment' },
      { label: 'Project & environment access', helpId: 'access-grants' },
    ],
  },

  labels: {
    title: 'Labels',
    summary:
      'Coloured tags you can put on any service, whatever project it is in, like "experimental", "customer-x" or "high-traffic". A label belongs to a workspace; operators can also make one for the whole server.',
    sections: [
      {
        heading: 'Managing labels',
        steps: [
          'Press New label and choose a name and colour.',
          'Add it to services from the Tags card in each service\'s Settings tab.',
          'Use the label filter in the top bar to narrow the Services list to matching services.',
        ],
        tip: 'Rename or recolour a label here and every tagged service follows — no need to touch the services themselves.',
      },
    ],
    related: [
      { label: 'Projects', helpId: 'projects' },
      { label: 'Services list', helpId: 'services' },
    ],
  },
};
