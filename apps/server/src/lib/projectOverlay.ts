/**
 * The part of a project's private network that Swarm services share (X4).
 *
 * A project's bridge (`nd-proj-<slug>`, `lib/projectNetwork.ts`) is one
 * host's, and a Swarm task may run on any member. So once a project whose
 * private network is on has a Swarm service, that service's deploy makes a
 * second network, the encrypted, attachable overlay `nd-projnet-<project id>`. The
 * Swarm service answers on it under its slug, and the project's Docker
 * services on the panel host join it too, beside the bridge: the running ones
 * at once, without a restart, and every later container before it starts. A
 * project without a Swarm service has no overlay and nothing changes for it.
 *
 * Docker services on a node do not join. Measured on two daemons (Docker
 * 28.5.2, December 31, 2026): a plain container on an overlay cannot start on
 * a worker that cannot reach the manager, so a node that reboots while the
 * panel host is down would leave the service stopped, where the same container
 * without the overlay comes back. On the panel host, which is the only
 * manager, joined containers came back after a restart and after a crash.
 *
 * The proxy never joins it, like the bridge.
 *
 * It is named after the project's id, which is never given out twice. A slug
 * is free again once its project is deleted, while containers may still be on
 * the network; a new project of that slug, perhaps of another workspace,
 * would have joined them.
 */
import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { type DB, projects, serviceProjects, services } from '@ninedeploy/db';
import { ensureEncryptedOverlay, overlayNetworkState } from '../kernel/drivers/swarmOrchestrator.js';
import { capture, run } from './exec.js';
import { networkContainers } from './inventory.js';
import { projectNetworkKey } from './projectNetwork.js';

const swallow = (): void => undefined;
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A project whose overlay is meant: the id names the network, the slug is for the log. */
export interface OverlayProject { id: number; slug: string }

/** Canonical name of a project's overlay. Nothing the proxy re-attaches itself by (`reapTraefikNetworks`) can be in it. */
export const PROJECT_OVERLAY_PREFIX = 'nd-projnet-';
export const projectOverlayName = (projectId: number): string => `${PROJECT_OVERLAY_PREFIX}${projectId}`;

/** A Docker service of its own: a preview never joins its parent's project network. */
const notPreview = and(eq(services.type, 'docker'), or(isNull(services.isEphemeralPreview), eq(services.isEphemeralPreview, false)), isNull(services.previewParentServiceId));

/** The projects (private network on) that hold a Swarm service. */
export async function projectsWithSwarmService(db: DB): Promise<Map<number, OverlayProject & { key: string }>> {
  const rows = await db
    .select({ id: projects.id, slug: projects.slug, networkById: projects.networkById })
    .from(projects)
    .innerJoin(serviceProjects, eq(serviceProjects.projectId, projects.id))
    .innerJoin(services, eq(services.id, serviceProjects.serviceId))
    .where(and(eq(projects.privateNetwork, true), eq(services.orchestrator, 'swarm'), notPreview));
  return new Map(rows.map((row) => [row.id, { id: row.id, slug: row.slug, key: projectNetworkKey(row) }]));
}

/** Of the projects a deployment joins the networks of (`projectNetworkKey`), those whose overlay it joins too. */
export async function deploymentProjectOverlays(db: DB, projectKeys: readonly string[]): Promise<OverlayProject[]> {
  if (projectKeys.length === 0) return [];
  return [...(await projectsWithSwarmService(db)).values()].filter((project) => projectKeys.includes(project.key)).map(({ id, slug }) => ({ id, slug }));
}

/** The project's plain Docker services, by where they run. */
async function dockerServicesOf(db: DB, projectId: number) {
  return db
    .select({ id: services.id, slug: services.slug, serverId: services.serverId })
    .from(services)
    .innerJoin(serviceProjects, eq(serviceProjects.serviceId, services.id))
    .where(and(eq(serviceProjects.projectId, projectId), notPreview, or(isNull(services.orchestrator), ne(services.orchestrator, 'swarm'))));
}

/** Connect one container under an alias. Idempotent; the container's default route stays on its own bridge. */
async function connect(name: string, container: string, alias: string, log: (line: string) => void): Promise<void> {
  const state = await capture('docker', ['inspect', container, '--format', '{{json .NetworkSettings.Networks}}']).catch(() => '');
  if (state && state.includes(`"${name}"`)) return;
  log(`joining ${container} to ${name} as "${alias}"`);
  try {
    await run('docker', ['network', 'connect', '--alias', alias, '--gw-priority', '-1', name, container], {}, swallow);
  } catch (err) {
    if (!/gw-priority|unknown flag/i.test(reason(err))) throw err;
    await run('docker', ['network', 'connect', '--alias', alias, name, container], {}, swallow);
  }
}

/**
 * Put a panel-host container on the overlays of its projects, before it
 * starts. Only on one that is there: the Swarm service's deploy makes it, and
 * asking for it proves the manager answers — a container joined to an overlay
 * the manager cannot serve would not start at all. A failure is said and the
 * deploy goes on.
 */
export async function joinProjectOverlays(overlayProjects: readonly OverlayProject[], container: string, alias: string, log: (line: string) => void): Promise<void> {
  for (const { id, slug: projectSlug } of overlayProjects) {
    const name = projectOverlayName(id);
    try {
      if ((await overlayNetworkState(name)) !== 'encrypted') {
        log(`The project "${projectSlug}" has no Swarm network yet; its Swarm services make it at their next deploy, and ${container} joins it then.`);
        continue;
      }
      await connect(name, container, alias, log);
    } catch (err) {
      log(`⚠ ${container} could not join ${name} (${reason(err)}) — the project's Swarm services cannot reach it by name until its next deploy.`);
    }
  }
}

/**
 * Before a Swarm service's spec is written: make each project's overlay, and
 * put the project's Docker containers of the panel host on it, so the first
 * task finds them by name. Returns the overlays the service itself takes. One
 * that cannot be made is said and left out; the service runs without it.
 */
export async function prepareSwarmProjectOverlays(db: DB, projectKeys: readonly string[], log: (line: string) => void): Promise<string[]> {
  const ready: string[] = [];
  if (projectKeys.length === 0) return ready;
  // A key ends in the project's slug, which narrows the read; the key itself decides.
  const slugs = projectKeys.map((key) => key.slice(key.indexOf('_') + 1));
  const found = (await db.select({ id: projects.id, slug: projects.slug, networkById: projects.networkById }).from(projects).where(inArray(projects.slug, slugs)))
    .filter((project) => projectKeys.includes(projectNetworkKey(project)));
  if (found.length < projectKeys.length) log('⚠ Swarm: a project of this service was deleted meanwhile; the service does not join its private network.');
  for (const { id, slug: projectSlug } of found) {
    const name = projectOverlayName(id);
    try {
      await ensureEncryptedOverlay(name, true, log);
    } catch (err) {
      log(`⚠ Swarm: this service does not join the private network of project "${projectSlug}" (${reason(err)}) — the project's other services cannot reach it by name.`);
      continue;
    }
    ready.push(name);
    try {
      const siblings = await dockerServicesOf(db, id);
      for (const sibling of siblings.filter((s) => s.serverId == null)) {
        const names = await capture('docker', ['ps', '-a', '--filter', 'label=ninedeploy.managed=service', '--filter', `label=ninedeploy.service=${sibling.id}`, '--format', '{{.Names}}']);
        for (const container of names.split(/\s+/).filter(Boolean)) {
          await connect(name, container, sibling.slug, log).catch((err: unknown) =>
            log(`⚠ ${container} could not join ${name} (${reason(err)}) — the project's Swarm services cannot reach it by name until its next deploy.`));
        }
      }
      const onNodes = siblings.filter((s) => s.serverId != null).map((s) => s.slug);
      if (onNodes.length > 0) {
        log(`⚠ Swarm: ${onNodes.slice(0, 5).join(', ')}${onNodes.length > 5 ? ', …' : ''} of project "${projectSlug}" run${onNodes.length === 1 ? 's' : ''} on a node as a plain container and cannot be reached by name from here, nor reach this service: only Swarm services and the panel host's Docker services share a network.`);
      }
    } catch (err) {
      log(`⚠ Swarm: could not put the other services of project "${projectSlug}" on ${name} (${reason(err)}); each one joins at its next deploy.`);
    }
  }
  return ready;
}

/**
 * Remove a project's overlay when nothing needs it: no Swarm service of the
 * project is left in the database (`docker ps` on the manager does not show
 * the tasks of other nodes) and no container of this host is on it, a stopped
 * one included. Docker itself refuses while a task uses it. Never throws.
 */
export async function removeProjectOverlayIfUnused(db: DB, projectId: number, log: (line: string) => void): Promise<void> {
  const name = projectOverlayName(projectId);
  try {
    if ((await projectsWithSwarmService(db)).has(projectId)) return;
    if ((await overlayNetworkState(name)) === 'missing') return;
    const held = await networkContainers(name);
    if (held.length > 0) {
      log(`the project's Swarm network ${name} stays: ${held.slice(0, 5).join(', ')}${held.length > 5 ? ', …' : ''} still on it`);
      return;
    }
    await run('docker', ['network', 'rm', name], {}, swallow);
    log(`removed the project's Swarm network ${name}`);
  } catch (err) {
    log(`the project's Swarm network ${name} stays: ${reason(err)}`);
  }
}
