import type { NineDeployClient } from '@ninedeploy/sdk';
import { c, spinner, table } from '../lib/format.js';

export async function workspacesList(client: NineDeployClient): Promise<void> {
  const list = await spinner('Fetching workspaces', () => client.workspaces.list());
  if (list.length === 0) {
    console.log('  No workspaces found.');
    return;
  }
  table(
    list.map((w) => ({
      id: w.id,
      name: w.name,
      slug: w.slug,
      role: w.myRole,
      members: w.memberCount,
      projects: w.projectCount,
      created: new Date(w.createdAt).toLocaleDateString(),
    })),
    ['id', 'name', 'slug', 'role', 'members', 'projects', 'created'],
  );
}

export async function workspacesGet(client: NineDeployClient, id: string): Promise<void> {
  const wsId = Number.parseInt(id, 10);
  if (Number.isNaN(wsId)) {
    throw new Error('Workspace ID must be an integer');
  }
  const ws = await spinner('Fetching workspace', () => client.workspaces.get(wsId));
  console.log(`\n  Workspace #${ws.id}: ${ws.name} (${ws.slug})`);
  console.log(`  Role:        ${ws.myRole}`);
  if (ws.description) console.log(`  Description: ${ws.description}`);
  console.log(`  Created:     ${new Date(ws.createdAt).toLocaleString()}`);
  console.log('\n  Members:');
  table(
    ws.members.map((m) => ({
      userId: m.userId,
      nameEmail: m.name ? `${m.name} <${m.email}>` : m.email,
      role: m.role,
      joined: new Date(m.createdAt).toLocaleDateString(),
    })),
    ['userId', 'nameEmail', 'role', 'joined'],
  );
}

export async function workspacesCreate(client: NineDeployClient, name: string, opts: { description?: string }): Promise<void> {
  const ws = await spinner('Creating workspace', () =>
    client.workspaces.create({
      name,
      description: opts.description,
    }),
  );
  console.log(`  ✓ Workspace #${ws.id} created: ${ws.name} (${ws.slug})`);
}

export async function workspacesDelete(client: NineDeployClient, id: string): Promise<void> {
  const wsId = Number.parseInt(id, 10);
  if (Number.isNaN(wsId)) {
    throw new Error('Workspace ID must be an integer');
  }
  await spinner('Deleting workspace', () => client.workspaces.delete(wsId));
  console.log(`  ✓ Workspace #${wsId} deleted.`);
}

/** A limit as the commands print it: the number, or `none` for 0. */
const ceiling = (max: number): string => (max > 0 ? String(max) : 'none');

/** What `ninedeploy workspaces limits` prints for each limit. */
const limit = (held: number, max: number): string => `${held} held, limit ${ceiling(max)}`;

/**
 * N17: a workspace's limits and what it holds now. With a `--services`,
 * `--databases` or `--concurrent-deploys` flag the limits are set first — an
 * instance operator's call; a flag left out keeps its value and 0 removes the
 * limit — and what is printed is the result.
 */
export async function workspacesLimits(
  client: NineDeployClient,
  id: string,
  opts: { services?: number; databases?: number; concurrentDeploys?: number } = {},
): Promise<void> {
  const wsId = Number.parseInt(id, 10);
  if (Number.isNaN(wsId)) {
    throw new Error('Workspace ID must be an integer');
  }
  const setting = opts.services !== undefined || opts.databases !== undefined || opts.concurrentDeploys !== undefined;
  const limits = await spinner(setting ? 'Setting workspace limits' : 'Fetching workspace limits', () =>
    setting
      ? client.workspaces.limits.set(wsId, {
          ...(opts.services !== undefined && { maxServices: opts.services }),
          ...(opts.databases !== undefined && { maxDatabases: opts.databases }),
          ...(opts.concurrentDeploys !== undefined && { maxConcurrentDeploys: opts.concurrentDeploys }),
        })
      : client.workspaces.limits.get(wsId),
  );
  console.log(`\n  Workspace #${limits.workspaceId} — limits`);
  console.log(`  Services:          ${limit(limits.services, limits.maxServices)}`);
  console.log(`  Databases:         ${limit(limits.databases, limits.maxDatabases)}`);
  console.log(`  Deploys at once:   ${limits.deploys} running, limit ${ceiling(limits.maxConcurrentDeploys)}`);
}

/**
 * N17: the limits every workspace made afterwards starts with. With a
 * `--services`, `--databases` or `--concurrent-deploys` flag they are set
 * first — an instance operator's call; a flag left out keeps its value and 0
 * removes the limit — and what is printed is the result. No workspace that
 * exists changes.
 */
export async function workspacesDefaultLimits(
  client: NineDeployClient,
  opts: { services?: number; databases?: number; concurrentDeploys?: number } = {},
): Promise<void> {
  const setting = opts.services !== undefined || opts.databases !== undefined || opts.concurrentDeploys !== undefined;
  const limits = await spinner(setting ? 'Setting the limits of new workspaces' : 'Fetching the limits of new workspaces', () =>
    setting
      ? client.workspaces.defaultLimits.set({
          ...(opts.services !== undefined && { maxServices: opts.services }),
          ...(opts.databases !== undefined && { maxDatabases: opts.databases }),
          ...(opts.concurrentDeploys !== undefined && { maxConcurrentDeploys: opts.concurrentDeploys }),
        })
      : client.workspaces.defaultLimits.get(),
  );
  console.log('\n  Limits of a new workspace');
  console.log(`  Services:          limit ${ceiling(limits.maxServices)}`);
  console.log(`  Databases:         limit ${ceiling(limits.maxDatabases)}`);
  console.log(`  Deploys at once:   limit ${ceiling(limits.maxConcurrentDeploys)}`);
}

const USAGE_COLUMNS = ['id', 'name', 'deploys', 'cpuHours', 'memGbHours', 'diskGbHours', 'egressGb', 'requests'];

/**
 * N17: what a workspace's services used in a window (`--days`, 1–90; 30
 * without it) — the usage report's figures for that workspace. The cost is an
 * instance operator's; it is printed and exported for one. With `--csv` the
 * spreadsheet file the server makes is written to stdout as it is, and
 * nothing else is, so it can be redirected into a file.
 */
export async function workspacesUsage(client: NineDeployClient, id: string, opts: { days?: number; csv?: boolean } = {}): Promise<void> {
  const wsId = Number.parseInt(id, 10);
  if (Number.isNaN(wsId)) {
    throw new Error('Workspace ID must be an integer');
  }
  if (opts.csv) {
    process.stdout.write(await client.workspaces.usage.csv(wsId, { days: opts.days }));
    return;
  }
  const usage = await spinner('Fetching workspace usage', () => client.workspaces.usage.get(wsId, { days: opts.days }));
  const costs = usage.currency !== null;
  console.log(`\n  Workspace #${usage.workspaceId}: ${usage.name} — last ${usage.days} day(s)`);
  table(
    usage.services.map((s) => ({
      id: s.serviceId,
      name: s.name,
      deploys: s.deploys,
      cpuHours: s.cpuCoreHours,
      memGbHours: s.memoryGbHours,
      diskGbHours: s.diskGbHours,
      egressGb: s.egressGb,
      requests: s.requests,
      ...(costs && { cost: s.cost ?? '—' }),
    })),
    costs ? [...USAGE_COLUMNS, 'cost'] : USAGE_COLUMNS,
  );
  const total = usage.totals;
  console.log(
    `  Total: ${total.cpuCoreHours} CPU hours, ${total.memoryGbHours} GiB-hours of memory, ${total.diskGbHours} GB-hours of disk, ${total.egressGb} GB out, ${total.requests} requests` +
      (costs ? `, ${total.cost ?? '—'} ${usage.currency}` : ''),
  );
  if (usage.days > usage.historyDays) {
    console.log(c.gray(`  CPU and memory are kept for ${usage.historyDays} day(s): the rest of the window under-counts them.`));
  }
  if (!usage.trafficAnalytics) {
    console.log(c.gray('  Traffic analytics is off: bandwidth and requests are not counted.'));
  }
}
