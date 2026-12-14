import type { NineDeployClient } from '@ninedeploy/sdk';
import { spinner, table } from '../lib/format.js';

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

/** What `ninedeploy workspaces limits` prints for each limit. */
const limit = (held: number, max: number): string => `${held} held, limit ${max > 0 ? max : 'none'}`;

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
  console.log(`  Deploys at once:   ${limits.deploys} running, limit ${limits.maxConcurrentDeploys > 0 ? limits.maxConcurrentDeploys : 'none'}`);
}
