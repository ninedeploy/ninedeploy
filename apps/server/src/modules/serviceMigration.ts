import { and, eq } from 'drizzle-orm';
import {
  buildConfigs, buildPack as buildPackValues, databaseAttachments, databases, type DB, type dbEngine, domains, envVars, services, webhooks,
} from '@ninedeploy/db';
import type { FastifyPluginAsync } from 'fastify';
import { containerPath, createDomain, domainPatch, envVarName, gitBranch, gitRepoUrl, httpPath, updateService, webhookCreate } from '@ninedeploy/schemas';
import { z } from '@oxog/vld';
import { decrypt, encrypt } from '../lib/crypto.js';
import { badRequest, conflict, isUniqueViolation, notFound, parseId as num } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { slugifyWithSuffix } from '../lib/slug.js';
import { assertSlugVolumeNotRetained } from '../lib/retainedSlugVolume.js';
import { materialiseComposeFile } from '../lib/composeWorkspace.js';
import { assertMayUseHostPrivilege } from '../lib/hostPrivilege.js';
import { assertMayWriteVaultRefs } from '../lib/vault.js';
import { getSettingString } from '../lib/settings.js';
import {
  applyPortableDomainSettings,
  applyPortableServiceSettings,
  notCarriedSecrets,
  readPortableDomainSettings,
  readPortableServiceSettings,
  type PortableDomainSettings,
  type PortableReport,
  type PortableServiceSettings,
} from '../lib/portableSettings.js';
import { basicAuthForDisplay, basicAuthForStorage, basicAuthProblem } from '../lib/htpasswd.js';
import { domainAllowlistForStorage } from '../lib/ipAllowlist.js';
import { parseHeaders, routedPath } from '../engine/proxy.js';
import { hostsCollide, normalizeHost, ownZoneClaimRefusal } from '../lib/domainVerification.js';

// What a bundle carries beside the fields it always had: each optional, so one
// of an older panel still imports, and each by the rule of the route that sets it.
const runtimeFields = updateService.shape;
const bundleRuntime = z.object({
  healthCheck: runtimeFields.healthCheck,
  healthCommand: runtimeFields.healthCommand,
  healthTimeoutSeconds: runtimeFields.healthTimeoutSeconds,
  replicas: runtimeFields.replicas,
  dockerLabels: runtimeFields.dockerLabels,
  gitLfs: runtimeFields.gitLfs,
  cmd: z.array(z.string()).min(1).nullable().optional(),
});
type BundleRuntime = z.infer<typeof bundleRuntime>;
const buildFields = updateService.shape.build.unwrap().shape;
const bundleBuild = z.object({
  outputDir: buildFields.outputDir,
  staticSpa: buildFields.staticSpa,
  buildArgs: buildFields.buildArgs,
  buildTarget: buildFields.buildTarget,
  preDeployCmd: buildFields.preDeployCmd,
  postDeployCmd: buildFields.postDeployCmd,
  preStopCmd: buildFields.preStopCmd,
  restartPolicy: buildFields.restartPolicy,
  stopGraceSeconds: buildFields.stopGraceSeconds,
});
type BundleBuild = z.infer<typeof bundleBuild>;
/** A domain's routing extras: who may reach it, among them. */
const bundleRouting = domainPatch.omit({ ssl: true });
type BundleRouting = z.infer<typeof bundleRouting>;

/** `fields` without the ones that are not set. */
const setOnly = <T extends object>(fields: T): { [K in keyof T]?: NonNullable<T[K]> } =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null)) as { [K in keyof T]?: NonNullable<T[K]> };

interface ServiceBundle {
  version: string;
  exportedAt: string;
  service: {
    name: string;
    type: string;
    repoUrl: string | null;
    branch: string;
    image: string | null;
    port: number | null;
    volumeMount: string | null;
    /** Routed service of a compose stack, and — for an inline stack — its
     * whole YAML, so the bundle can rebuild the workspace on the new host. */
    composeService?: string | null;
    composeContent?: string | null;
    healthPath: string;
    cpuShares: number;
    cpuLimitMilli: number;
    memLimitMb: number;
  } & BundleRuntime;
  buildConfig: ({
    buildPack: string;
    baseDir: string;
    installCmd: string | null;
    buildCmd: string | null;
    startCmd: string | null;
    dockerfilePath: string | null;
  } & BundleBuild) | null;
  envVars: Array<{ key: string; value: string; isSecret: boolean }>;
  domains: Array<{ hostname: string; path: string; ssl: boolean; settings?: PortableDomainSettings; routing?: BundleRouting }>;
  /** S3: configuration kept in settings rows (restart limit, error pages, CI pipeline, …). Absent in older bundles. */
  settings?: PortableServiceSettings;
  /** S3: secrets the source had that are not in the bundle; the import repeats them so the operator creates new ones. */
  notCarried?: string[];
  webhooks: Array<{ branch: string; events: string[]; secret: string; watchPaths?: string | null }>;
  attachments: Array<{ envAlias: string; databaseName: string; databaseEngine: string }>;
}

/**
 * Per-service export/import. Mounted under /services. Admin-only: the exported
 * bundle contains every secret (env vars, webhook secrets) in PLAINTEXT.
 */
export const serviceMigrationRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);
  app.addHook('preHandler', app.requireAdmin);

  // ── Export: download a service as a JSON bundle ──────────────────────
  app.get('/:id/export', async (req, reply) => {
    const id = num((req.params as { id: string }).id);
    const svc = await app.db.query.services.findFirst({ where: eq(services.id, id) });
    if (!svc) throw notFound('Service not found');

    const [bc, envs, doms, hooks, atts] = await Promise.all([
      app.db.query.buildConfigs.findFirst({ where: eq(buildConfigs.serviceId, id) }),
      app.db.query.envVars.findMany({ where: eq(envVars.serviceId, id) }),
      app.db.query.domains.findMany({ where: eq(domains.serviceId, id) }),
      app.db.query.webhooks.findMany({ where: eq(webhooks.serviceId, id) }),
      app.db.query.databaseAttachments.findMany({ where: eq(databaseAttachments.serviceId, id) }),
    ]);

    // Resolve attachment database names
    const attachmentInfos = [];
    for (const a of atts) {
      const attachedDb = await app.db.query.databases.findFirst({ where: eq(databases.id, a.databaseId) });
      if (attachedDb) attachmentInfos.push({ envAlias: a.envAlias, databaseName: attachedDb.name, databaseEngine: attachedDb.engine });
    }

    const bundle: ServiceBundle = {
      version: '1.0.0',
      exportedAt: new Date().toISOString(),
      service: {
        name: svc.name,
        type: svc.type,
        repoUrl: svc.repoUrl,
        branch: svc.branch,
        image: svc.image,
        port: svc.port,
        volumeMount: svc.volumeMount,
        composeService: svc.composeService,
        composeContent: svc.composeContent,
        healthPath: svc.healthPath,
        cpuShares: svc.cpuShares,
        cpuLimitMilli: svc.cpuLimitMilli,
        memLimitMb: svc.memLimitMb,
        ...setOnly({ healthCheck: svc.healthCheck, healthCommand: svc.healthCommand, healthTimeoutSeconds: svc.healthTimeoutSeconds, replicas: svc.replicas, dockerLabels: svc.dockerLabels, gitLfs: svc.gitLfs, cmd: svc.cmd }),
      },
      buildConfig: bc ? {
        buildPack: bc.buildPack,
        baseDir: bc.baseDir,
        installCmd: bc.installCmd,
        buildCmd: bc.buildCmd,
        startCmd: bc.startCmd,
        dockerfilePath: bc.dockerfilePath,
        ...setOnly({
          outputDir: bc.outputDir, staticSpa: bc.staticSpa, buildArgs: bc.buildArgs, buildTarget: bc.buildTarget, preDeployCmd: bc.preDeployCmd,
          postDeployCmd: bc.postDeployCmd, preStopCmd: bc.preStopCmd, restartPolicy: bc.restartPolicy, stopGraceSeconds: bc.stopGraceSeconds,
        }),
      } : null,
      envVars: envs.map((e) => ({ key: e.key, value: decrypt(e.valueEncrypted), isSecret: e.isSecret })),
      domains: await Promise.all(
        doms.map(async (d) => {
          const settings = await readPortableDomainSettings(app.db, d.id);
          const routing = setOnly({
            redirectWww: d.redirectWww || null, headers: d.headers, basicAuth: basicAuthForDisplay(d.basicAuth), ipAllowlist: d.ipAllowlist,
            rateLimitAverage: d.rateLimitAverage, rateLimitBurst: d.rateLimitBurst, redirects: d.redirects,
          });
          return { hostname: d.hostname, path: d.path, ssl: d.ssl, ...(Object.keys(routing).length > 0 && { routing }), ...(Object.keys(settings).length > 0 && { settings }) };
        }),
      ),
      settings: await readPortableServiceSettings(app.db, id),
      notCarried: [
        ...(await notCarriedSecrets(app.db, id)),
        // What an operator granted the container on this host is granted again on the next one.
        ...(svc.dockerSocket ? ['Docker socket access (grant it again under Service → Settings)'] : []),
        ...(svc.runtimeOptions ? ['advanced container options (set them again under Service → Settings)'] : []),
      ],
      // F193: the path filter decides which pushes deploy — dropping it made
      // every push redeploy the service after the move.
      webhooks: hooks.map((w) => ({ branch: w.branch, events: w.events, secret: decrypt(w.secretEncrypted), watchPaths: w.watchPaths ?? null })),
      attachments: attachmentInfos,
    };

    // r283: the bundle is every env var and webhook secret of the service in
    // plaintext — the most sensitive read on the instance leaves a trail.
    // Counts only; never the values.
    void audit(app.db, req.user!.id, 'service.export', svc.name, {
      serviceId: svc.id,
      envVars: bundle.envVars.length,
      webhooks: bundle.webhooks.length,
    });
    reply.type('application/json').header('content-disposition', `attachment; filename="${svc.slug}-export.json"`);
    return bundle;
  });

  // ── Import: recreate a service from a JSON bundle ────────────────────
  app.post('/import', async (req) => {
    const raw = req.body as ServiceBundle;
    if (!raw?.service?.name) throw badRequest('Invalid bundle: missing service data');
    // Validate/normalize the shape: unknown enum values rejected, missing
    // optional arrays defaulted (a malformed bundle must 400, not crash a
    // handler with a TypeError on .map of undefined).
    if (raw.service.type !== 'docker' && raw.service.type !== 'pm2' && raw.service.type !== 'compose') {
      throw badRequest('Invalid bundle: service.type must be "docker", "pm2", or "compose"');
    }
    // A bundle rebuilds the service row from foreign JSON — the same
    // host-privilege gate POST /services applies has to apply here, or an
    // imported pm2/compose/static-pack bundle would create a member-owned
    // service the deploy gate then has to refuse one step later.
    assertMayUseHostPrivilege(req.user!, {
      type: raw.service.type,
      build: raw.buildConfig ?? null,
    });
    if (raw.buildConfig && !(buildPackValues as readonly string[]).includes(raw.buildConfig.buildPack)) {
      throw badRequest(`Invalid bundle: buildConfig.buildPack must be one of ${buildPackValues.join(', ')}`);
    }
    // F194: the same remote/ref rules POST and PATCH /services apply. The git
    // sinks rely on them (lib/git.ts: a leading-dash branch is read as an
    // option; vetCloneTarget lets file:// and local paths through).
    if (raw.service.repoUrl != null && !gitRepoUrl.safeParse(raw.service.repoUrl).success) {
      throw badRequest('Invalid bundle: service.repoUrl must be an http(s) or ssh URL');
    }
    if (raw.service.branch !== undefined && !gitBranch.safeParse(raw.service.branch).success) {
      throw badRequest(`Invalid bundle: invalid branch name ${JSON.stringify(raw.service.branch)}`);
    }
    if (raw.service.volumeMount != null && !containerPath.safeParse(raw.service.volumeMount).success) {
      throw badRequest(`Invalid bundle: invalid volumeMount ${JSON.stringify(raw.service.volumeMount)}`);
    }
    if (raw.service.port != null && (typeof raw.service.port !== 'number' || !Number.isInteger(raw.service.port) || raw.service.port < 1 || raw.service.port > 65535)) {
      throw badRequest(`Invalid bundle: service.port must be an integer between 1 and 65535`);
    }
    if (raw.service.healthPath != null && raw.service.healthPath !== '' && !httpPath.safeParse(raw.service.healthPath).success) {
      throw badRequest(`Invalid bundle: invalid healthPath ${JSON.stringify(raw.service.healthPath)}`);
    }
    for (const field of ['cpuShares', 'cpuLimitMilli', 'memLimitMb'] as const) {
      if (raw.service[field] != null && !runtimeFields[field].safeParse(raw.service[field]).success) {
        throw badRequest(`Invalid bundle: service.${field} is out of range`);
      }
    }
    const checked = <T>(schema: z.ZodType<T>, value: unknown, where: string): T => {
      const parsed = schema.safeParse(value);
      if (parsed.success) return parsed.data;
      const issue = parsed.error.issues[0]!;
      throw badRequest(`Invalid bundle: ${[where, ...issue.path].join('.')}: ${issue.message}`);
    };
    const runtime = setOnly(checked(bundleRuntime, raw.service, 'service'));
    const buildExtras = setOnly(checked(bundleBuild, raw.buildConfig ?? {}, 'buildConfig'));
    const bundle: ServiceBundle = {
      ...raw,
      envVars: Array.isArray(raw.envVars) ? raw.envVars : [],
      domains: Array.isArray(raw.domains) ? raw.domains : [],
      webhooks: Array.isArray(raw.webhooks) ? raw.webhooks : [],
      attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
      buildConfig: raw.buildConfig ?? null,
    };
    // r601: the r510 write-time vault gate, applied to the bundle's env as a
    // whole BEFORE the service row exists — an imported service gets no
    // owner and no tags, so for a non-operator nothing allows a reference.
    // (The route is operator-only today; this keeps the rule in one place if
    // that ever widens.)
    await assertMayWriteVaultRefs(
      app.db,
      req.user!,
      { kind: 'newService', name: bundle.service.name, workspaceIds: [], projectIds: [] },
      bundle.envVars.map((e) => (typeof e?.value === 'string' ? e.value : '')),
    );

    // r656: everything the bundle carries is validated and claim-checked
    // BEFORE the first write, and the writes run in one transaction. The
    // import used to insert the service row first and then validate env keys,
    // domains and webhooks one by one — any later failure (a bad key, a
    // duplicate hostname's raw UNIQUE error, a non-string secret) left a
    // half-built service behind and answered 500.
    const seenEnvKeys = new Set<string>();
    for (const e of bundle.envVars) {
      if (typeof e?.key !== 'string' || !envVarName.safeParse(e.key).success) {
        throw badRequest(`Invalid bundle: bad env var key ${JSON.stringify(e?.key)}`);
      }
      if (seenEnvKeys.has(e.key)) {
        throw badRequest(`Invalid bundle: duplicate env var key ${JSON.stringify(e.key)}`);
      }
      seenEnvKeys.add(e.key);
      if (typeof e.value !== 'string') {
        throw badRequest(`Invalid bundle: env var ${e.key} has no value`);
      }
    }
    for (const w of bundle.webhooks) {
      if (typeof w?.branch !== 'string' || typeof w.secret !== 'string' || !Array.isArray(w.events)) {
        throw badRequest('Invalid bundle: each webhook needs a branch, an events list and a secret');
      }
      if (!gitBranch.safeParse(w.branch).success) {
        throw badRequest(`Invalid bundle: invalid webhook branch ${JSON.stringify(w.branch)}`);
      }
      // F193: same glob limits the webhook API applies (the patterns are matched per push).
      if (w.watchPaths != null && !webhookCreate.shape.watchPaths.safeParse(w.watchPaths).success) {
        throw badRequest('Invalid bundle: a webhook watchPaths value is not a safe glob list');
      }
    }
    // F192: an attachment's alias becomes an env KEY at deploy
    // (pipeline: env[envAlias] = connection string) and the env-file writer
    // escapes values only — same rule as the env keys above and the attach
    // route (createAttachment.envAlias).
    for (const a of bundle.attachments) {
      if (typeof a?.envAlias !== 'string' || !envVarName.safeParse(a.envAlias).success) {
        throw badRequest(`Invalid bundle: bad attachment env alias ${JSON.stringify(a?.envAlias)}`);
      }
    }
    const domainRows = await claimBundleDomains(app.db, bundle.domains);

    // Unique slug to avoid conflicts
    const slug = slugifyWithSuffix(bundle.service.name, Date.now().toString(36).slice(-4));
    // r351: the suffix is time-derived, not a guarantee — an imported
    // `volumeMount` must not land on a deleted service's retained volume.
    await assertSlugVolumeNotRetained(slug, bundle.service.type);

    const svc = await app.db.transaction(async (tx) => {
      const [created] = await tx.insert(services).values({
        // r656: the importing operator owns the service. Without an owner,
        // every owner-scoped decision downstream (project-link trust, vault
        // allowlist, manifest attachments) treated it as nobody's.
        ownerUserId: req.user!.id,
        name: bundle.service.name,
        slug,
        // Narrowed by the runtime validation above.
        type: bundle.service.type as 'docker' | 'pm2' | 'compose',
        repoUrl: bundle.service.repoUrl,
        branch: bundle.service.branch,
        image: bundle.service.image,
        port: bundle.service.port,
        volumeMount: bundle.service.volumeMount,
        composeService: bundle.service.composeService ?? null,
        composeContent: bundle.service.composeContent ?? null,
        healthPath: bundle.service.healthPath || '/',
        cpuShares: bundle.service.cpuShares || 0,
        cpuLimitMilli: bundle.service.cpuLimitMilli || 0,
        memLimitMb: bundle.service.memLimitMb || 0,
        ...runtime,
        status: 'idle',
      }).returning();
      if (!created) throw badRequest('Could not create service');

      // Build config
      if (bundle.buildConfig) {
        const bc = bundle.buildConfig;
        await tx.insert(buildConfigs).values({
          serviceId: created.id,
          buildPack: bc.buildPack as (typeof buildPackValues)[number],
          baseDir: bc.baseDir || '/',
          installCmd: bc.installCmd,
          buildCmd: bc.buildCmd,
          startCmd: bc.startCmd,
          dockerfilePath: bc.dockerfilePath,
          ...buildExtras,
        });
      }

      // Env vars (re-encrypt with this instance's master key). Keys were
      // validated above with the same charset the normal env API enforces —
      // a key containing `=` or a newline would inject into the deploy env-file.
      for (const e of bundle.envVars) {
        await tx.insert(envVars).values({
          serviceId: created.id,
          scope: 'service',
          scopeKey: created.id,
          key: e.key,
          valueEncrypted: encrypt(e.value),
          isSecret: Boolean(e.isSecret),
        });
      }

      // Domains (only custom ones, skip wildcard auto-domains) — claimed above.
      if (domainRows.length > 0) {
        try {
          await tx
            .insert(domains)
            .values(domainRows.map(({ redirectWww: _named, ...d }) => ({ ...d, serviceId: created.id, status: 'active' as const, verifiedAt: new Date() })));
        } catch (err) {
          // A route registered between the claim check and this insert.
          if (isUniqueViolation(err)) {
            throw conflict('A domain in the bundle was registered by another service while importing — import again');
          }
          throw err;
        }
      }

      // Webhooks (re-encrypt secrets)
      const webhookRows = bundle.webhooks.map((w) => ({
        serviceId: created.id,
        branch: w.branch,
        events: w.events,
        secretEncrypted: encrypt(w.secret),
        watchPaths: w.watchPaths?.trim() || null,
        active: true,
      }));
      if (webhookRows.length > 0) {
        await tx.insert(webhooks).values(webhookRows);
      }

      // Attachments (best-effort: match the database by name AND engine — a
      // same-named database of a different engine must not be attached, or the
      // service would receive wrong-protocol credentials).
      for (const a of bundle.attachments) {
        const match = await tx.query.databases.findFirst({
          where: and(
            eq(databases.name, a.databaseName),
            eq(databases.engine, a.databaseEngine as (typeof dbEngine)[number]),
          ),
        });
        // 0.16 T6 (design §5.5): a database on a node is reachable only from
        // services on that node, so it is not attached elsewhere. Panel-host
        // databases keep the 0.15 behaviour.
        if (match && (match.serverId == null || match.serverId === (created.serverId ?? null))) {
          await tx.insert(databaseAttachments).values({
            serviceId: created.id,
            databaseId: match.id,
            envAlias: a.envAlias,
          });
        }
      }
      return created;
    });

    // S3: settings-row configuration, after the commit and through each
    // feature's own validation. A refused value is reported, never fatal.
    const settingsReport: PortableReport = await applyPortableServiceSettings(app.db, svc, bundle.settings, { kind: 'import' });
    const importedDomains = await app.db.query.domains.findMany({ where: eq(domains.serviceId, svc.id) });
    for (const d of bundle.domains) {
      if (!d?.settings) continue;
      const parsed = bundleDomain.safeParse(d);
      if (!parsed.success) continue;
      const host = normalizeHost(parsed.data.hostname);
      const row = importedDomains.find((r) => r.hostname === host && r.path === parsed.data.path);
      if (row) await applyPortableDomainSettings(app.db, row.id, row.hostname, svc, d.settings, settingsReport);
    }
    // The www redirect routes a second host, which has to pass the claim rules of its own: the panel asks for them, an import does not.
    for (const d of domainRows) {
      if (d.redirectWww) settingsReport.skipped.push({ setting: `${d.hostname} www redirect`, reason: 'it routes a second host: turn it on under Service → Domains, which checks that host' });
    }
    const notCarried = Array.isArray(bundle.notCarried) ? bundle.notCarried.filter((n): n is string => typeof n === 'string').slice(0, 10) : [];
    void audit(app.db, req.user!.id, 'service.import', svc.name, { serviceId: svc.id, settings: settingsReport.applied, skipped: settingsReport.skipped.length });
    // An inline stack has no repository to clone, so its workspace has to be
    // rebuilt from the bundle before the first deploy on this host — after
    // the commit, so a rolled-back import leaves no workspace behind.
    if (svc.composeContent) materialiseComposeFile(svc.id, svc.composeContent);

    return {
      ok: true,
      serviceId: svc.id,
      slug,
      message: `Service "${bundle.service.name}" imported. Deploy to activate.`,
      settings: settingsReport,
      notCarried,
    };
  });
};

/**
 * r656: the bundle's domains, normalised and checked against the same claim
 * rules a new route meets — before anything is written. They used to be
 * inserted `active` as-is: a bundle naming a host another service routes got
 * either a raw UNIQUE error (500, half-built service) or, on a different
 * path, a second router silently stacked on that service's hostname. A bundle
 * is foreign JSON, so a collision refuses the import with a 409 that names
 * the host, instead of taking the route over (an operator who means to move
 * it removes it from the old service first, or adds it later in the panel).
 * Names without a dot (internal-only) are skipped, as before.
 */
async function claimBundleDomains(
  db: DB,
  raw: ServiceBundle['domains'],
): Promise<ClaimedDomain[]> {
  const out: ClaimedDomain[] = [];
  if (raw.length === 0) return out;
  let panelDomain: string | null = process.env['NINEDEPLOY_DOMAIN'] ?? null;
  try {
    panelDomain = (await getSettingString(db, 'panel_domain', null)) ?? panelDomain;
  } catch {
    /* settings table unavailable — fall back to the env */
  }
  const existing = await db.query.domains.findMany();
  const seen = new Set<string>();
  for (const d of raw) {
    const parsed = bundleDomain.safeParse(d);
    if (!parsed.success) {
      throw badRequest(`Invalid bundle: domain ${JSON.stringify((d as { hostname?: unknown } | null)?.hostname ?? null)} — ${parsed.error.issues[0]!.message}`);
    }
    const hostname = normalizeHost(parsed.data.hostname);
    if (!hostname.includes('.')) continue;
    const key = `${hostname}|${parsed.data.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const retry = 'remove it from the bundle\'s "domains" and import again, then add it under Service → Domains once it is free';
    if (panelDomain && hostsCollide(hostname, panelDomain)) {
      throw conflict(`Bundle domain ${hostname} is reserved for the NineDeploy panel — ${retry}`);
    }
    const holder = existing.find((r) => hostsCollide(r.hostname, hostname));
    if (holder) {
      throw conflict(`Bundle domain ${hostname} is already routed by service #${holder.serviceId} — ${retry}`);
    }
    // The importer is an operator, so an instance-zone wildcard is theirs to
    // carry over; another service's automatic domain is not.
    if (!hostname.startsWith('*.')) {
      const refusal = await ownZoneClaimRefusal(db, 0, hostname);
      if (refusal) throw conflict(`Bundle domain ${hostname} ${refusal} — ${retry}`);
    }
    const { headers, basicAuth, ipAllowlist, redirects, ...limits } = parsed.data.routing ?? {};
    const authProblem = basicAuthProblem(basicAuth);
    if (authProblem) throw badRequest(`Invalid bundle: domain ${hostname} — ${authProblem}`, 'invalid_basic_auth');
    out.push({
      hostname, path: parsed.data.path, ssl: parsed.data.ssl, ...limits,
      ...(headers ? { headers: JSON.stringify(parseHeaders(headers)) } : {}),
      ...(basicAuth ? { basicAuth: basicAuthForStorage(basicAuth) } : {}),
      ...(ipAllowlist ? { ipAllowlist: domainAllowlistForStorage(ipAllowlist) } : {}),
      ...(redirects?.length ? { redirects } : {}),
    });
  }
  return out;
}

const bundleDomain = createDomain.pick({ hostname: true, ssl: true }).extend({
  // A path saved before `routablePath` is carried over as the one the old panel's proxy routed (`/api/*` as `/api/`).
  path: z.string().max(200).regex(/^\//, 'must start with "/"').default('/').transform((p) => routedPath(p)),
  routing: bundleRouting.optional(),
});
type ClaimedDomain = Pick<typeof domains.$inferInsert, 'hostname' | 'path' | 'ssl' | 'redirectWww' | 'headers' | 'basicAuth' | 'ipAllowlist' | 'rateLimitAverage' | 'rateLimitBurst' | 'redirects'>;
