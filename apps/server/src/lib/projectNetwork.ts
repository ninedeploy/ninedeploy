/**
 * A project's private network (X4).
 *
 * Off by default. On, every Docker service of the project joins a second
 * bridge, `nd-proj-<project id>_<project slug>`, where its process starts,
 * under an alias that is the service's slug — so `http://<service slug>:<port>`
 * reaches it from the project's other services, and from nowhere else. The
 * service's own bridge (`nd-svc-<slug>`, `lib/serviceBridge.ts`) stays its
 * only door to the proxy, its databases and the internet. A service in
 * several projects with the network on joins each of them.
 *
 * Measured on the real engine (Docker 29.10.1): the alias answers with the
 * container's address on the project's bridge; a service of another project
 * neither resolves the name nor reaches the address; the proxy, on the
 * service bridges alone, keeps routing; a main container and a replica under
 * one alias answer two addresses. Joining a second bridge moves a container's
 * default route to it unless the join carries a lower gateway priority, so the
 * join carries one — and on a daemon without the flag `projectBridgeCidrs`
 * keeps a project's egress rule true by naming the project's bridge too.
 *
 * The bridge is made when a deploy first needs it. It is taken away when a
 * service of the project is deleted and nothing else runs on it, and the
 * Doctor names one whose project is gone or has the network off.
 *
 * Services on a node join too, through the agent that starts them
 * (`lib/nodeProjectNetwork.ts`): only `docker.runSpec` names a network there.
 */
import { and, eq } from 'drizzle-orm';
import { type DB, projects, serviceProjects } from '@ninedeploy/db';
import { capture, run } from './exec.js';
import { networkContainers } from './inventory.js';

const swallow = (): void => undefined;
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What names a project's bridge. */
export interface ProjectNetworkOwner { id: number; slug: string; networkById: boolean | null }

/**
 * The key a project's bridge is named by. A slug is free again once its
 * project is deleted, while containers may still be on the bridge; a new
 * project of that slug, perhaps of another workspace, would have joined them
 * (F2504). So the key carries the id, which is never given out twice, and an
 * underscore no slug can hold. A project from before keeps its bare slug: its
 * running containers are on that bridge, and would lose each other one deploy
 * at a time if it were renamed.
 */
export const projectNetworkKey = (project: ProjectNetworkOwner): string => (project.networkById ? `${project.id}_${project.slug}` : project.slug);

/** Name of the bridge of a project network key ({@link projectNetworkKey}). */
export const projectBridgeName = (key: string): string => `nd-proj-${key}`;

/**
 * The network keys of a service's projects whose private network is on — the bridges
 * its containers join.
 */
export async function privateNetworkProjects(db: DB, serviceId: number): Promise<string[]> {
  const rows = await db
    .select({ id: projects.id, slug: projects.slug, networkById: projects.networkById })
    .from(serviceProjects)
    .innerJoin(projects, eq(projects.id, serviceProjects.projectId))
    .where(and(eq(serviceProjects.serviceId, serviceId), eq(projects.privateNetwork, true)));
  return rows.map(projectNetworkKey);
}

/**
 * The project network keys a deployment joins the bridges of. Never a preview's —
 * an ephemeral one or a kept fork: it must not reach the parent's services —
 * nor a service another builder than the docker one runs. On the panel host
 * the docker builder joins each bridge as it starts a container; on a node
 * the pipeline makes each bridge there and the agent joins the container
 * (`lib/nodeProjectNetwork.ts`).
 */
export async function deploymentProjectNetworks(
  db: DB,
  service: { id: number; type: string; isEphemeralPreview: boolean | null; previewParentServiceId: number | null },
): Promise<string[]> {
  if (service.type !== 'docker' || service.isEphemeralPreview === true || service.previewParentServiceId != null) return [];
  return privateNetworkProjects(db, service.id);
}

/** Make the bridge of a project network key if it is not there. The proxy never joins it. */
export async function ensureProjectBridge(projectKey: string, log: (line: string) => void): Promise<string> {
  const name = projectBridgeName(projectKey);
  const list = await capture('docker', ['network', 'ls', '--filter', `name=^${name}$`, '--format', '{{.Name}}']);
  if (!list.includes(name)) {
    log(`creating the project's bridge ${name}`);
    await run('docker', ['network', 'create', name], {}, log);
  }
  return name;
}

/**
 * Put a container on the project's bridge under an alias. Idempotent. The join
 * carries a lower gateway priority so the container's default route stays on
 * its own bridge; a daemon without the flag joins without it.
 */
export async function joinProjectBridge(
  projectKey: string,
  container: string,
  alias: string,
  log: (line: string) => void,
): Promise<void> {
  const name = projectBridgeName(projectKey);
  const state = await capture('docker', ['inspect', container, '--format', '{{json .NetworkSettings.Networks}}']).catch(() => '');
  if (state && state.includes(`"${name}"`)) return;
  await ensureProjectBridge(projectKey, log);
  log(`joining ${container} to ${name} as "${alias}"`);
  try {
    await run('docker', ['network', 'connect', '--alias', alias, '--gw-priority', '-1', name, container], {}, swallow);
  } catch (err) {
    if (!/gw-priority|unknown flag/i.test(reason(err))) throw err;
    await run('docker', ['network', 'connect', '--alias', alias, name, container], {}, swallow);
  }
}

/**
 * A container joins every bridge of the list (`privateNetworkProjects`). A
 * join that fails is said and the deploy goes on: the service runs, only it
 * cannot be reached by name from the project's other services.
 */
export async function joinProjectNetworks(
  projectKeys: readonly string[],
  container: string,
  alias: string,
  log: (line: string) => void,
): Promise<void> {
  for (const projectKey of projectKeys) {
    const name = projectBridgeName(projectKey);
    try {
      await joinProjectBridge(projectKey, container, alias, log);
    } catch (err) {
      const failure = reason(err);
      const poolsFull = /predefined address pools|fully subnetted/i.test(failure);
      log(
        `⚠ ${container} could not join the project's bridge ${name} (${failure}) — the project's other services ` +
        'cannot reach it by name until its next deploy.' +
        (poolsFull
          ? ' Docker\'s default address pools have room for about 30 bridges in all: give the host more address space ' +
            '("/etc/docker/daemon.json" → "default-address-pools", then restart Docker), or remove networks it no longer needs.'
          : ''),
      );
    }
  }
}

/**
 * Remove the project's bridge when no container needs it; one on it keeps it,
 * a stopped one too — Docker would let the bridge go, and the container could
 * not start again. Safe to call when the bridge is already gone. Never throws.
 */
export async function removeProjectBridgeIfEmpty(projectKey: string, log: (line: string) => void): Promise<void> {
  const name = projectBridgeName(projectKey);
  let held: string[];
  try {
    held = await networkContainers(name);
  } catch (err) {
    log(`the project's bridge ${name} stays: could not read what is on it (${reason(err)})`);
    return;
  }
  if (held.length > 0) {
    log(`the project's bridge ${name} stays: ${held.slice(0, 5).join(', ')}${held.length > 5 ? ', …' : ''} still on it`);
    return;
  }
  try {
    await run('docker', ['network', 'rm', name], {}, swallow);
    log(`removed the project's bridge ${name}`);
  } catch {
    // Already gone.
  }
}
