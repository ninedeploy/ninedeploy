import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { sources, type DB } from '@ninedeploy/db';
import {
  gitopsConfigInput,
  type GitopsApplyStep,
  type GitopsCheck,
  type GitopsDriftItem,
  type GitopsPlan,
  type GitopsPlanStep,
  type GitopsView,
  type InstanceSpec,
  type InstanceSpecService,
} from '@ninedeploy/schemas';
import { audit } from '../lib/audit.js';
import { aliasFor } from '../lib/databaseAlias.js';
import { repoAddress } from '../lib/cloneFailure.js';
import { badRequest } from '../lib/errors.js';
import { claimTokenHost } from '../lib/sourceTokenHosts.js';
import {
  buildAfter,
  changedBuild,
  exportBuild,
  fileValue,
  getGitopsConfig,
  getGitopsConfigSnapshot,
  getLastCheck,
  loadLive,
  readSpecFromRepo,
  renderInstanceSpec,
  runGitopsCheck,
  setGitopsConfig,
  setLastCheck,
  computeDrift,
  SERVICE_PATCH_FIELDS,
  volumeLabelOf,
  volumeNameOf,
  type GitopsDeps,
  type LiveInstance,
} from '../lib/instanceGitops.js';

/**
 * G5.3 instance-wide GitOps, mounted under /v1/gitops. Operators only: the
 * file describes every project of the instance.
 *
 * Planning and applying read the file afresh and make the same steps from it
 * ({@link planInstance}): the plan shows them and runs nothing, applying runs
 * them through the ordinary API with the caller's own credentials, so every
 * check those routes make still applies. Both create and update; neither
 * deletes (`extra` items stay until someone removes them).
 */
export function instanceGitopsRoutes(deps?: GitopsDeps): FastifyPluginAsync {
  return async (app) => {
    app.addHook('onRequest', app.authenticate);
    app.addHook('preHandler', app.requireOperator);

    // The file, read afresh: a plan and an apply never work from a stored check.
    const readDesired = async (cfg: NonNullable<GitopsView['config']>): Promise<{ spec: InstanceSpec; commit: string | null }> => {
      try {
        return await readSpecFromRepo(app.db, cfg, deps);
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : String(err), 'gitops_read_failed');
      }
    };

    app.get('/', async (): Promise<GitopsView> => ({ config: await getGitopsConfig(app.db), lastCheck: await getLastCheck(app.db) }));

    app.put('/', async (req): Promise<GitopsView> => {
      const cfg = gitopsConfigInput.parse(req.body ?? {});
      if (cfg.sourceId != null && !(await app.db.query.sources.findFirst({ where: eq(sources.id, cfg.sourceId) }))) {
        throw badRequest('That git source does not exist', 'gitops_source_unknown');
      }
      // Operator-only route: a source with no host of its own is bound to this one.
      await claimTokenHost(app.db, cfg.sourceId, cfg.repoUrl);
      await setGitopsConfig(app.db, cfg);
      void audit(app.db, req.user!.id, 'gitops.config', `${cfg.repoUrl}#${cfg.branch}:${cfg.path}${cfg.enabled ? '' : ' (paused)'}`);
      return { config: cfg, lastCheck: await getLastCheck(app.db) };
    });

    app.delete('/', async (req) => {
      await setGitopsConfig(app.db, null);
      await setLastCheck(app.db, null);
      void audit(app.db, req.user!.id, 'gitops.config', 'removed');
      return { ok: true };
    });

    app.post('/check', async (req): Promise<GitopsCheck> => {
      if (!(await getGitopsConfig(app.db))) throw badRequest('Configure the repository first', 'gitops_not_configured');
      const { check } = await runGitopsCheck(app.db, deps);
      void audit(app.db, req.user!.id, 'gitops.check', check.error ? `failed: ${check.error}`.slice(0, 300) : `${check.drift.length} difference(s)`);
      return check;
    });

    // The live instance as the file: the write-back of edits made in the UI.
    app.get('/export', async (req, reply) => {
      const file = renderInstanceSpec((await loadLive(app.db)).spec);
      if ((req.query as { format?: string }).format === 'json') return { file };
      reply.header('content-type', 'application/yaml; charset=utf-8');
      reply.header('content-disposition', 'attachment; filename="ninedeploy-instance.yaml"');
      return file;
    });

    // N14: what applying would do, step by step, with what is known in advance to be refused. Nothing runs.
    app.post('/plan', async (req): Promise<GitopsPlan> => {
      const { config: cfg } = await getGitopsConfigSnapshot(app.db);
      if (!cfg) throw badRequest('Configure the repository first', 'gitops_not_configured');
      const { spec: desired, commit } = await readDesired(cfg);
      const steps = await planInstance(app.db, desired, null);
      void audit(app.db, req.user!.id, 'gitops.plan', `${commit?.slice(0, 7) ?? '?'}: ${steps.length} step(s), ${steps.filter((s) => s.refusal !== undefined).length} refused in advance`);
      return { steps, check: { at: new Date().toISOString(), commit, error: null, drift: computeDrift(desired, (await loadLive(app.db)).spec) } };
    });

    app.post('/apply', async (req): Promise<{ steps: GitopsApplyStep[]; check: GitopsCheck }> => {
      const { config: cfg, revision } = await getGitopsConfigSnapshot(app.db);
      if (!cfg) throw badRequest('Configure the repository first', 'gitops_not_configured');
      const { spec: desired, commit } = await readDesired(cfg);
      const steps = await planInstance(app.db, desired, callerOf(app, req));
      const check: GitopsCheck = { at: new Date().toISOString(), commit, error: null, drift: computeDrift(desired, (await loadLive(app.db)).spec) };
      // Completed steps still belong to this caller; only the current config
      // may publish their result into the shared last-check record.
      await setLastCheck(app.db, check, revision);
      const failed = steps.filter((s) => !s.ok).length;
      void audit(app.db, req.user!.id, 'gitops.apply', `${commit?.slice(0, 7) ?? '?'}: ${steps.length - failed} applied, ${failed} failed, ${check.drift.length} difference(s) left`);
      return { steps, check };
    });
  };
}

/**
 * One request to an ordinary route, made as the caller (their credentials,
 * so their checks apply). It throws the route's refusal; creating a database
 * starts it, as the route does.
 */
type Call = (item: string, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => Promise<void>;

function callerOf(app: FastifyInstance, req: FastifyRequest): Call {
  const headers: Record<string, string> = {};
  for (const h of ['authorization', 'cookie']) {
    const v = req.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  return async (_item, method, url, payload) => {
    // The content type goes with a body only: Fastify refuses an empty JSON body.
    const res = await app.inject({ method, url, headers: payload === undefined ? headers : { ...headers, 'content-type': 'application/json' }, ...(payload === undefined ? {} : { payload }) });
    if (res.statusCode < 400) return;
    let error = `HTTP ${res.statusCode}`;
    try {
      error = (res.json() as { error?: { message?: string } }).error?.message ?? error;
    } catch {
      /* not JSON */
    }
    throw new Error(error);
  };
}

/** A step while it is made: how it runs, for applying. */
interface Step extends GitopsPlanStep {
  run?: (call: Call) => Promise<void>;
}

const serviceOf = (instance: LiveInstance, project: string, slug: string): InstanceSpecService | undefined =>
  instance.spec.projects.find((p) => p.slug === project)?.services.find((s) => s.slug === slug);

/**
 * The steps that bring the instance to the file, in dependency order: projects,
 * services, domains, grants, N14's databases and the attachments that hand
 * them to services, then N14's build settings, secret references and volumes
 * (the volumes last: attaching one redeploys the service). One source for the
 * plan and for applying.
 *
 * With `call`, every step not refused in advance runs, each phase against the
 * instance as the phases before it left it. Without it, nothing runs and each
 * phase sees what the steps before it would have made (a made thing has no id
 * yet; the steps say what they would ask, not where).
 *
 * A step is refused in advance when the file cannot be had however the routes
 * answer: a workspace or a node that does not exist, a slug that belongs to
 * something outside the file, something the file would change after it was
 * made (a database's engine, version, node or extensions). It is in the steps
 * with its reason, for the plan and for applying alike.
 */
export async function planInstance(db: DB, desired: InstanceSpec, call: Call | null): Promise<GitopsApplyStep[]> {
  const steps: GitopsApplyStep[] = [];
  // What the phases would make, added to the plan's instance as they go (applying reloads the real one instead).
  let projected: LiveInstance | null = null;
  const phase = async (): Promise<LiveInstance> => {
    if (call) return loadLive(db);
    projected ??= await loadLive(db);
    return projected;
  };
  const made = (make: (instance: LiveInstance) => void) => {
    if (projected) make(projected);
  };
  const outcome = (step: Step, ok: boolean, error: string | undefined): GitopsApplyStep => ({ item: step.item, kind: step.kind, action: step.action, change: step.change, ...(step.refusal !== undefined ? { refusal: step.refusal } : {}), ok, ...(error !== undefined ? { error } : {}) });
  const refuse = (kind: GitopsDriftItem['kind'], action: GitopsPlanStep['action'], item: string, change: Record<string, unknown>, refusal: string): void => {
    steps.push({ item, kind, action, change, refusal, ok: false, error: refusal });
  };
  const add = async (step: Step): Promise<void> => {
    if (step.refusal !== undefined) {
      steps.push(outcome(step, false, step.refusal));
      return;
    }
    if (!call || !step.run) {
      steps.push(outcome(step, true, undefined));
      return;
    }
    try {
      await step.run(call);
      steps.push(outcome(step, true, undefined));
    } catch (err) {
      steps.push(outcome(step, false, err instanceof Error ? err.message : String(err)));
    }
  };

  // 1. Projects.
  let now = await phase();
  for (const p of desired.projects) {
    const workspaceId = p.workspace ? now.workspaceIds.get(p.workspace) : undefined;
    const change = { name: p.name, description: p.description ?? null, ...(p.workspace ? { workspace: p.workspace } : {}) };
    const have = now.spec.projects.find((x) => x.slug === p.slug);
    if (p.workspace && workspaceId === undefined) {
      refuse('project', 'create', `project ${p.slug}`, change, `No workspace ${p.workspace}`);
      continue;
    }
    if (!have) {
      await add({
        item: `create project ${p.slug}`,
        kind: 'project',
        action: 'create',
        change,
        run: (call) => call(`create project ${p.slug}`, 'POST', '/v1/projects', { name: p.name, slug: p.slug, description: p.description ?? null, ...(workspaceId ? { workspaceId } : {}) }),
      });
      made((instance) => {
        instance.spec.projects.push({ slug: p.slug, name: p.name, ...(p.description !== undefined ? { description: p.description } : {}), ...(p.workspace ? { workspace: p.workspace } : {}), services: [], grants: [] });
        instance.projectIds.set(p.slug, { id: -1, workspaceId: workspaceId ?? null });
      });
      continue;
    }
    const patch: Record<string, unknown> = {};
    if (p.name !== have.name) patch['name'] = p.name;
    if (p.description !== undefined && fileValue('description', p.description) !== (have.description ?? null)) patch['description'] = p.description;
    if (workspaceId !== undefined && p.workspace !== have.workspace) patch['workspaceId'] = workspaceId;
    if (Object.keys(patch).length) {
      // Said as the file says it, not as the route is asked.
      const changed: Record<string, unknown> = {};
      if (patch['name'] !== undefined) changed['name'] = p.name;
      if (patch['description'] !== undefined) changed['description'] = p.description;
      if (patch['workspaceId'] !== undefined) changed['workspace'] = p.workspace;
      await add({
        item: `update project ${p.slug}`,
        kind: 'project',
        action: 'update',
        change: changed,
        run: (call) => call(`update project ${p.slug}`, 'PATCH', `/v1/projects/${now.projectIds.get(p.slug)!.id}`, patch),
      });
      made((instance) => {
        const row = instance.spec.projects.find((x) => x.slug === p.slug)!;
        if (patch['name'] !== undefined) row.name = String(patch['name']);
        if (patch['description'] !== undefined) row.description = patch['description'] as string | null;
        if (patch['workspaceId'] !== undefined) row.workspace = p.workspace;
      });
    }
  }

  // 2. Services.
  now = await phase();
  for (const p of desired.projects) {
    const project = now.projectIds.get(p.slug);
    if (!project) continue; // its creation is refused or failed; reported above
    for (const s of p.services) {
      const have = serviceOf(now, p.slug, s.slug);
      if (!have) {
        if (now.serviceIds.has(s.slug)) {
          refuse('service', 'create', `create service ${p.slug}/${s.slug}`, { slug: s.slug, type: s.type }, `The slug ${s.slug} is taken by a service outside project ${p.slug}`);
          continue;
        }
        // N14: the build as the create route takes it: all but the single-page fallback, which is patched after.
        const { staticSpa: _staticSpa, ...buildAtCreate } = s.build ?? {};
        void _staticSpa;
        const payload = {
          name: s.name ?? s.slug,
          slug: s.slug,
          type: s.type,
          tagProjectIds: [project.id],
          ...(s.image ? { image: s.image } : {}),
          ...(s.repoUrl ? { repoUrl: s.repoUrl } : {}),
          ...(s.branch ? { branch: s.branch } : {}),
          ...(s.port ? { port: s.port } : {}),
          ...(s.volumeMount ? { volumeMount: s.volumeMount } : {}),
          ...(s.build ? { build: buildAtCreate } : {}),
        };
        const { tagProjectIds: _tagProjectIds, build: _build, ...created } = payload;
        void _tagProjectIds;
        void _build;
        await add({
          item: `create service ${p.slug}/${s.slug}`,
          kind: 'service',
          action: 'create',
          change: { name: created.name, type: s.type, ...(s.image ? { image: s.image } : {}), ...(s.repoUrl ? { repoUrl: repoAddress(s.repoUrl) } : {}), ...(s.branch ? { branch: s.branch } : {}), ...(s.port ? { port: s.port } : {}), ...(s.volumeMount ? { volumeMount: s.volumeMount } : {}), ...(s.build ? { build: buildAtCreate } : {}) },
          run: (call) => call(`create service ${p.slug}/${s.slug}`, 'POST', '/v1/services', payload),
        });
        made((instance) => {
          // The build the service is left with: what it was created with, the rest as it never was set.
          instance.spec.projects.find((x) => x.slug === p.slug)!.services.push({ ...created, ...(exportBuild(buildAtCreate) ? { build: exportBuild(buildAtCreate) } : {}), domains: [] });
          instance.serviceIds.set(s.slug, -1);
        });
        continue;
      }
      const patch: Record<string, unknown> = {};
      for (const f of SERVICE_PATCH_FIELDS) {
        if (s[f] !== undefined && fileValue(f, s[f]) !== (have[f] ?? null)) patch[f] = s[f];
      }
      if (Object.keys(patch).length) {
        await add({
          item: `update service ${p.slug}/${s.slug}`,
          kind: 'service',
          action: 'update',
          change: { ...patch, ...(s.repoUrl !== undefined && patch['repoUrl'] !== undefined ? { repoUrl: repoAddress(s.repoUrl) } : {}) },
          run: (call) => call(`update service ${p.slug}/${s.slug}`, 'PATCH', `/v1/services/${now.serviceIds.get(s.slug)}`, patch),
        });
        made((instance) => {
          Object.assign(serviceOf(instance, p.slug, s.slug)!, patch);
        });
      }
    }
  }

  // 3. Domains.
  now = await phase();
  for (const p of desired.projects) {
    for (const s of p.services) {
      const have = serviceOf(now, p.slug, s.slug);
      if (!have) continue;
      const got = new Set(have.domains.map((d) => d.toLowerCase()));
      for (const d of s.domains) {
        if (got.has(d.toLowerCase())) continue;
        await add({
          item: `add domain ${d} to ${p.slug}/${s.slug}`,
          kind: 'domain',
          action: 'update',
          change: { hostname: d.toLowerCase() },
          run: (call) => call(`add domain ${d} to ${p.slug}/${s.slug}`, 'POST', `/v1/services/${now.serviceIds.get(s.slug)}/domains`, { hostname: d.toLowerCase() }),
        });
        made((instance) => {
          serviceOf(instance, p.slug, s.slug)!.domains.push(d.toLowerCase());
        });
      }
    }
  }

  // 4. Grants.
  now = await phase();
  for (const p of desired.projects) {
    const project = now.projectIds.get(p.slug);
    if (!project) continue;
    const haveGrants = new Map(now.spec.projects.find((x) => x.slug === p.slug)?.grants.map((g) => [g.email, g.role]) ?? []);
    for (const g of p.grants) {
      const role = haveGrants.get(g.email);
      if (role === g.role) continue;
      const change = { email: g.email, role: g.role };
      if (project.workspaceId == null) {
        refuse('grant', role === undefined ? 'create' : 'update', `grant ${g.email} on ${p.slug}`, change, `Project ${p.slug} is in no workspace`);
        continue;
      }
      if (role === undefined) {
        await add({
          item: `grant ${g.email} ${g.role} on ${p.slug}`,
          kind: 'grant',
          action: 'create',
          change,
          run: (call) => call(`grant ${g.email} ${g.role} on ${p.slug}`, 'POST', `/v1/workspaces/${project.workspaceId}/access-grants`, { email: g.email, projectId: project.id, role: g.role }),
        });
      } else {
        await add({
          item: `set ${g.email} to ${g.role} on ${p.slug}`,
          kind: 'grant',
          action: 'update',
          change,
          run: (call) => {
            const grant = now.grantIds.get(`${p.slug}/${g.email}`)!;
            return call(`set ${g.email} to ${g.role} on ${p.slug}`, 'PATCH', `/v1/workspaces/${grant.workspaceId}/access-grants/${grant.id}`, { role: g.role });
          },
        });
      }
      made((instance) => {
        const row = instance.spec.projects.find((x) => x.slug === p.slug)!;
        row.grants = [...row.grants.filter((x) => x.email !== g.email), { email: g.email, role: g.role }].sort((a, b) => a.email.localeCompare(b.email));
        instance.grantIds.set(`${p.slug}/${g.email}`, { id: -1, workspaceId: project.workspaceId! });
      });
    }
  }

  // 5. Databases (N14). Creating one starts it, as the route does; what was set when it was made is not changed.
  now = await phase();
  const nodeIds = (name: string) => [...now.nodeNames].filter(([, nodeName]) => nodeName === name).map(([id]) => id);
  for (const p of desired.projects) {
    const project = now.projectIds.get(p.slug);
    const haveProject = now.spec.projects.find((x) => x.slug === p.slug);
    if (!project || !haveProject) continue;
    for (const d of p.databases ?? []) {
      const key = `${p.slug}/${d.slug}`;
      const change = { engine: d.engine, ...(d.version !== undefined ? { version: d.version } : {}), ...(d.node !== undefined ? { node: d.node } : {}), ...(d.extensions.length ? { extensions: d.extensions } : {}) };
      const have = haveProject.databases?.find((x) => x.slug === d.slug);
      if (have) {
        const differs: string[] = [];
        if (d.engine !== have.engine) differs.push(`engine ${have.engine} → ${d.engine}`);
        if (d.version !== undefined && d.version !== have.version) differs.push(`version ${have.version ?? 'the engine default'} → ${d.version}`);
        if (d.node !== undefined && d.node !== (have.node ?? null)) differs.push(`node ${have.node ?? 'the panel host'} → ${d.node}`);
        if (d.extensions.length && [...d.extensions].sort().join(',') !== [...have.extensions].sort().join(',')) differs.push(`extensions ${have.extensions.join(', ') || 'none'} → ${d.extensions.join(', ')}`);
        if (differs.length) refuse('database', 'update', `database ${key}`, change, `Not applied: ${differs.join('; ')}. A database's engine, node and extensions are set when it is created, and its version changes by an upgrade, not by the instance file`);
        continue;
      }
      if (now.databaseIds.has(d.slug)) {
        refuse('database', 'create', `create database ${key}`, change, `The slug ${d.slug} is taken by a database outside project ${p.slug}`);
        continue;
      }
      let serverId: number | undefined;
      if (d.node !== undefined) {
        const named = nodeIds(d.node);
        if (named.length === 0) {
          refuse('database', 'create', `create database ${key}`, change, `No node is named ${d.node}`);
          continue;
        }
        if (named.length > 1) {
          refuse('database', 'create', `create database ${key}`, change, `${named.length} nodes are named ${d.node}: rename all but one`);
          continue;
        }
        serverId = named[0];
      }
      const payload = { name: d.name ?? d.slug, engine: d.engine, ...(d.version !== undefined ? { version: d.version } : {}), projectId: project.id, ...(serverId !== undefined ? { serverId } : {}), ...(d.extensions.length ? { extensions: d.extensions } : {}) };
      await add({
        item: `create database ${key}`,
        kind: 'database',
        action: 'create',
        change,
        run: (call) => call(`create database ${key}`, 'POST', '/v1/databases', payload),
      });
      made((instance) => {
        haveProject.databases = [...(haveProject.databases ?? []), { slug: d.slug, ...(d.name !== undefined ? { name: d.name } : {}), engine: d.engine, ...(d.version !== undefined ? { version: d.version } : {}), ...(d.node !== undefined ? { node: d.node } : {}), extensions: d.extensions }];
        instance.databaseIds.set(d.slug, { id: -1, projectId: project.id, engine: d.engine });
      });
    }
  }

  // 6. Attachments: a service gets a database's connection string in an environment variable.
  now = await phase();
  for (const p of desired.projects) {
    for (const s of p.services) {
      const have = serviceOf(now, p.slug, s.slug);
      const got = new Map((have?.databases ?? []).map((a) => [a.slug, a.alias]));
      const engineAlias = (slug: string) => { const d = now.databaseIds.get(slug); return d ? aliasFor(d.engine) : undefined; };
      const wanted = new Map((s.databases ?? []).map((a) => [a.slug, a.alias ?? engineAlias(a.slug)]));
      // A variable holds one database. The one that has it now has to be moved by the file too, to a variable that is free or freed in turn (two databases may trade theirs).
      const holderOf = (slug: string) => [...got].find(([other, alias]) => other !== slug && alias === wanted.get(slug))?.[0];
      const keptBy = (slug: string, seen: ReadonlySet<string> = new Set()): string | null => {
        const holder = holderOf(slug);
        if (holder === undefined || seen.has(holder)) return null;
        const to = wanted.get(holder);
        return to === undefined || to === got.get(holder) || keptBy(holder, new Set([...seen, slug])) !== null ? holder : null;
      };
      /** The attachments let go so far, by database: one a trade let go is only attached again. */
      const freed = new Set<string>();
      for (const a of s.databases ?? []) {
        const database = now.databaseIds.get(a.slug);
        const alias = a.alias ?? (database ? aliasFor(database.engine) : undefined);
        const change = { database: a.slug, alias: alias ?? null };
        const item = `attach ${a.slug} to ${p.slug}/${s.slug}${alias === undefined ? '' : ` as ${alias}`}`;
        if (!have) {
          refuse('attachment', 'attach', item, change, `Service ${p.slug}/${s.slug} is not created`);
          continue;
        }
        if (!database || alias === undefined) {
          refuse('attachment', 'attach', item, change, `Database ${a.slug} is in neither the instance nor the file`);
          continue;
        }
        const has = got.get(a.slug);
        if (has === alias) continue;
        const attach = (call: Call, item: string, slug = a.slug, envAlias = alias) => call(item, 'POST', `/v1/services/${now.serviceIds.get(s.slug)}/attachments`, { databaseId: now.databaseIds.get(slug)!.id, envAlias });
        if (has === undefined) {
          await add({ item, kind: 'attachment', action: 'attach', change, run: (call) => attach(call, item) });
        } else {
          // The one thing applying replaces: an attachment whose alias the file changes. Detach, then attach.
          const item = `reattach ${a.slug} to ${p.slug}/${s.slug} as ${alias} (now ${has})`;
          const kept = keptBy(a.slug);
          if (kept !== null) {
            refuse('attachment', 'reattach', item, { ...change, was: has }, `${alias} is held by database ${kept} on ${p.slug}/${s.slug}`);
            continue;
          }
          await add({
            item,
            kind: 'attachment',
            action: 'reattach',
            change: { ...change, was: has },
            run: async (call) => {
              const letGo = [a.slug, holderOf(a.slug)].filter((slug): slug is string => slug !== undefined && !freed.has(slug));
              const gone: string[] = [];
              try {
                for (const slug of letGo) {
                  await call(item, 'DELETE', `/v1/services/${now.serviceIds.get(s.slug)}/attachments/${now.attachmentIds.get(`${s.slug}/${slug}`)!.id}`);
                  gone.push(slug);
                  freed.add(slug);
                }
                await attach(call, item);
              } catch (err) {
                // The service keeps what it had: an attachment that could not be changed is not lost with it.
                for (const slug of gone) {
                  await attach(call, item, slug, got.get(slug)!).then(() => freed.delete(slug), () => undefined);
                }
                throw err;
              }
            },
          });
        }
        made((instance) => {
          const row = serviceOf(instance, p.slug, s.slug)!;
          row.databases = [...(row.databases ?? []).filter((x) => x.slug !== a.slug), { slug: a.slug, alias }].sort((x, y) => x.slug.localeCompare(y.slug));
        });
      }
    }
  }
  // 7. Build settings (N14): the keys the file names and the service does not hold, a service made in this
  // plan included (the create route takes all of them but the single-page fallback). Nothing deploys: a build
  // change takes effect at the service's next deploy, as a patch made in the panel does.
  now = await phase();
  for (const p of desired.projects) {
    for (const s of p.services) {
      const have = serviceOf(now, p.slug, s.slug);
      if (!have) continue; // its creation is refused or failed; reported above
      const changed = changedBuild(s.build, have.build);
      if (!changed.length) continue;
      const build = Object.fromEntries(changed.map((c) => [c.key, c.key === 'buildArgs' ? [...(c.desired as string[])].sort() : c.desired]));
      await add({
        item: `update build of ${p.slug}/${s.slug}`,
        kind: 'service',
        action: 'update',
        change: { build },
        run: (call) => call(`update build of ${p.slug}/${s.slug}`, 'PATCH', `/v1/services/${now.serviceIds.get(s.slug)}`, { build }),
      });
      made((instance) => {
        const row = serviceOf(instance, p.slug, s.slug)!;
        row.build = buildAfter(row.build, build);
      });
    }
  }

  // 8. Secret references (N14): a variable whose whole value is one reference, written as the env route takes
  // it. The route keeps the variable's own classification; the reference is resolved at the deploy.
  now = await phase();
  for (const p of desired.projects) {
    for (const s of p.services) {
      const have = serviceOf(now, p.slug, s.slug);
      for (const [name, reference] of Object.entries(s.secrets ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        const current = have?.secrets?.[name];
        const item = `${current === undefined ? 'add' : 'update'} secret ${name} on ${p.slug}/${s.slug}`;
        const change = { name, reference };
        if (!have) {
          refuse('secret', 'create', item, change, `Service ${p.slug}/${s.slug} is not created`);
          continue;
        }
        if (current === reference) continue;
        await add({
          item,
          kind: 'secret',
          action: current === undefined ? 'create' : 'update',
          change,
          run: (call) => call(item, 'POST', `/v1/services/${now.serviceIds.get(s.slug)}/env`, { key: name, value: reference, overwriteExisting: true }),
        });
        made((instance) => {
          const row = serviceOf(instance, p.slug, s.slug)!;
          row.secrets = { ...(row.secrets ?? {}), [name]: reference };
        });
      }
    }
  }

  // 9. Volumes (N14): what the panel does when someone adds a volume to a service. A volume the file names by
  // its label is made when it is attached; one named by its name must exist, as the route insists. Every
  // change here redeploys the service, so it comes last, with the rest of the file already in place.
  now = await phase();
  for (const p of desired.projects) {
    for (const s of p.services) {
      const have = serviceOf(now, p.slug, s.slug);
      for (const v of s.volumes ?? []) {
        const label = volumeLabelOf(v);
        const readOnly = v.readOnly ?? false;
        const change = { volume: label, path: v.path, ...(readOnly ? { readOnly: true } : {}) };
        if (!have) {
          refuse('volume', 'attach', `attach volume ${label} to ${p.slug}/${s.slug} at ${v.path}`, change, `Service ${p.slug}/${s.slug} is not created`);
          continue;
        }
        const name = volumeNameOf(s.slug, v);
        const has = have.volumes?.find((x) => volumeNameOf(s.slug, x) === name);
        if (!has) {
          const item = `attach volume ${label} to ${p.slug}/${s.slug} at ${v.path}`;
          // Two refusals the attach route makes that the file and the instance already tell.
          if (v.path === have.volumeMount) {
            refuse('volume', 'attach', item, change, `Path ${v.path} is where ${p.slug}/${s.slug} mounts its own data volume`);
            continue;
          }
          const taken = have.volumes?.find((x) => x.path === v.path);
          if (taken) {
            refuse('volume', 'attach', item, change, `Path ${v.path} is taken on ${p.slug}/${s.slug} by volume ${volumeLabelOf(taken)}`);
            continue;
          }
          await add({
            item,
            kind: 'volume',
            action: 'attach',
            change,
            run: (call) =>
              call(item, 'POST', `/v1/services/${now.serviceIds.get(s.slug)}/volumes`, {
                ...(v.create !== undefined ? { create: { label: v.create } } : { volumeName: v.name }),
                containerPath: v.path,
                ...(readOnly ? { readOnly: true } : {}),
              }),
          });
          made((instance) => {
            const row = serviceOf(instance, p.slug, s.slug)!;
            row.volumes = [...(row.volumes ?? []), v].sort((x, y) => volumeNameOf(s.slug, x).localeCompare(volumeNameOf(s.slug, y)));
            instance.volumeIds.set(`${s.slug}/${name}`, { id: -1 });
          });
          continue;
        }
        const patch: Record<string, unknown> = {};
        if (has.path !== v.path) patch['containerPath'] = v.path;
        if ((has.readOnly ?? false) !== readOnly) patch['readOnly'] = readOnly;
        if (!Object.keys(patch).length) continue;
        const moved = patch['containerPath'] !== undefined;
        const item = moved ? `move volume ${label} on ${p.slug}/${s.slug} to ${v.path}` : `set volume ${label} on ${p.slug}/${s.slug} ${readOnly ? 'read-only' : 'read-write'}`;
        await add({
          item,
          kind: 'volume',
          action: 'update',
          change: { volume: label, ...(moved ? { path: v.path, was: has.path } : {}), ...(patch['readOnly'] !== undefined ? { readOnly } : {}) },
          run: (call) => call(item, 'PATCH', `/v1/services/${now.serviceIds.get(s.slug)}/volumes/${now.volumeIds.get(`${s.slug}/${name}`)!.id}`, patch),
        });
        made((instance) => {
          const row = serviceOf(instance, p.slug, s.slug)!;
          const kept = (row.volumes ?? []).filter((x) => volumeNameOf(s.slug, x) !== name);
          row.volumes = [...kept, { ...has, ...(moved ? { path: v.path } : {}), ...(patch['readOnly'] !== undefined ? { readOnly } : {}) }].sort((x, y) => volumeNameOf(s.slug, x).localeCompare(volumeNameOf(s.slug, y)));
        });
      }
    }
  }
  return steps;
}
