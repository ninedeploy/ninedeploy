import { z } from '@oxog/vld';
import { containerPath, envVarName, gitBranch, gitRepoUrl, repoBaseDir, repoRelativePath } from './common.js';
import { buildArgNames, buildPack, dockerBuildTarget } from './service.js';

// ── Instance-wide GitOps (G5.3) ──────────────────────────────────────────────
//
// The instance's projects, their services, domains and project grants as one
// YAML file in a repository (N14: their databases too, and which service gets
// which database's connection string). The panel reads it on a schedule,
// reports the drift between the file and the instance, alerts on new drift,
// plans and applies the file on request through the ordinary API (never
// deleting anything).

const slug = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, 'lowercase letters, digits and dashes');

// ── N14: managed databases ─────────────────────────────────────────────────
// A project's databases and the attachments that hand a service a database's
// connection string. Credentials never cross: the file names a database by its
// slug, and the panel keeps the password.

export const instanceSpecDatabase = z
  .object({
    /** Unique across the instance (`databases_slug_idx`), as the panel's own slugs are. */
    slug,
    /** The name shown in the panel; the slug when omitted. It must shorten to the slug (`Orders` → `orders`), since the panel derives the slug from the name. */
    name: z.string().trim().min(1).max(100).optional(),
    engine: z.enum(['postgres', 'mysql', 'mariadb', 'redis', 'mongo', 'valkey', 'clickhouse', 'meilisearch', 'rabbitmq', 'keydb', 'dragonfly']),
    /** The engine's release. Omitted: not managed (the engine's default at creation). */
    version: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, dots, dashes and underscores').optional(),
    /** The node the database runs on, by its name; omitted: the panel host. Set at creation, never moved. */
    node: z.string().trim().min(1).max(100).optional(),
    extensions: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  })
  .strict();
export type InstanceSpecDatabase = z.infer<typeof instanceSpecDatabase>;

export const instanceSpecAttachment = z
  .union([
    /** The database, by the slug it has in the instance (in this project or another one). */
    slug,
    z
      .object({
        slug,
        /** The environment variable the service gets the connection string in. Omitted: the engine's own (`DATABASE_URL`, `REDIS_URL`, …). */
        alias: envVarName.optional(),
      })
      .strict(),
  ])
  .transform((value) => (typeof value === 'string' ? { slug: value } : value));
export type InstanceSpecAttachment = z.infer<typeof instanceSpecAttachment>;

// ── N14: build, storage and secret references ─────────────────────────────
// A service's build settings, where it mounts its own data volume, the other
// volumes mounted into it, and the environment variables that are secret
// references. No value crosses: a reference names where the panel looks a
// secret up at the deploy (`${{vault:path#field}}`), and it is all the file
// carries of a variable.

export const instanceSpecBuild = z
  .object({
    /** A key the file leaves out is not managed. */
    buildPack: buildPack.optional(),
    baseDir: repoBaseDir.optional(),
    installCmd: z.string().optional(),
    buildCmd: z.string().optional(),
    startCmd: z.string().optional(),
    dockerfilePath: repoRelativePath.optional(),
    outputDir: repoRelativePath.optional(),
    /** The static build pack's single-page fallback. */
    staticSpa: z.boolean().optional(),
    /** `null`: no command. */
    preDeployCmd: z.string().nullable().optional(),
    postDeployCmd: z.string().nullable().optional(),
    preStopCmd: z.string().nullable().optional(),
    restartPolicy: z.string().regex(/^(no|always|unless-stopped|on-failure(?::\d{1,3})?)$/).optional(),
    stopGraceSeconds: z.number().int().min(0).max(300).optional(),
    buildArgs: buildArgNames.optional(),
    buildTarget: dockerBuildTarget.optional(),
  })
  .strict();
export type InstanceSpecBuild = z.infer<typeof instanceSpecBuild>;

/** A label of a service's own volume: the panel makes the volume `nd-svc-<slug>-<label>`. */
const volumeLabel = z.string().min(1).max(40).regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes');

export const instanceSpecVolume = z
  .object({
    /** The service's own volume: `nd-svc-<slug>-<create>`, made when it is attached. */
    create: volumeLabel.optional(),
    /** A volume that exists, by its name: another service's, or a database's. */
    name: z.string().min(1).max(64).regex(/^nd-(svc|db)-[a-z0-9_.-]+$/, 'a managed volume (nd-svc-* or nd-db-*)').optional(),
    /** Where the service mounts it. */
    path: containerPath,
    readOnly: z.boolean().optional(),
  })
  .strict()
  .refine((v) => (v.create !== undefined) !== (v.name !== undefined), { message: 'exactly one of create and name', path: [] });
export type InstanceSpecVolume = z.output<typeof instanceSpecVolume>;

/**
 * One secret reference and nothing else, as ${{vault:path#field}} or ${{aws:id}}. As long as the env route
 * takes a value: every reference the panel holds is then one the file takes back.
 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal secret reference in the message, not a template
export const secretReference = z.string().max(32 * 1024).regex(/^\$\{\{[^{}]+\}\}$/, 'one secret reference, as ${{vault:path#field}}');

export const instanceSpecService = z
  .object({
    slug,
    name: z.string().min(1).max(100).optional(),
    type: z.enum(['docker', 'compose']).default('docker'),
    image: z.string().min(1).max(500).optional(),
    repoUrl: gitRepoUrl.optional(),
    branch: gitBranch.optional(),
    port: z.number().int().min(1).max(65535).optional(),
    /** Where the service mounts its own data volume (`nd-svc-<slug>-data`). */
    volumeMount: containerPath.optional(),
    /** N14: the service's build settings. */
    build: instanceSpecBuild.optional(),
    /** N14: environment variables whose whole value is a secret reference, resolved at the deploy. */
    secrets: z.record(envVarName.max(100), secretReference).optional(),
    /** N14: more volumes mounted into the service. */
    volumes: z.array(instanceSpecVolume).max(20).optional(),
    /** Hostnames routed to the service (path `/`). */
    domains: z.array(z.string().min(3).max(253)).max(50).default([]),
    /** N14: the databases whose connection strings the service gets. */
    databases: z.array(instanceSpecAttachment).max(20).optional(),
  })
  .strict();

export const instanceSpecGrant = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    role: z.enum(['viewer', 'member', 'admin']),
  })
  .strict();

export const instanceSpecProject = z
  .object({
    slug,
    name: z.string().trim().min(2).max(63),
    description: z.string().trim().max(500).nullable().optional(),
    /** The workspace slug; the project's current workspace when omitted. */
    workspace: slug.optional(),
    services: z.array(instanceSpecService).max(200).default([]),
    /** N14: the project's managed databases. A database with no project is not in the file. */
    databases: z.array(instanceSpecDatabase).max(200).optional(),
    grants: z.array(instanceSpecGrant).max(200).default([]),
  })
  .strict();

export const instanceSpec = z
  .object({
    version: z.literal('1'),
    projects: z.array(instanceSpecProject).max(500).default([]),
  })
  .strict();
export type InstanceSpec = z.infer<typeof instanceSpec>;
export type InstanceSpecProject = z.infer<typeof instanceSpecProject>;
export type InstanceSpecService = z.infer<typeof instanceSpecService>;

/** `PUT /v1/gitops`: where the file lives and how often it is read. */
export const gitopsConfigInput = z
  .object({
    enabled: z.boolean(),
    repoUrl: gitRepoUrl,
    branch: gitBranch.default('main'),
    path: z
      .string()
      .min(1)
      .max(200)
      .regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]+$/, 'a relative path inside the repository')
      .default('ninedeploy-instance.yaml'),
    /** A git source whose credential reads a private repository. */
    sourceId: z.number().int().positive().nullable().default(null),
    /** Minutes between scheduled checks; 0 checks only on request. */
    intervalMinutes: z.number().int().min(0).max(1440).default(15),
  })
  .strict();
export type GitopsConfigInput = z.infer<typeof gitopsConfigInput>;
export type GitopsConfig = z.output<typeof gitopsConfigInput>;

export interface GitopsDriftItem {
  kind: 'project' | 'service' | 'domain' | 'grant' | 'database' | 'attachment' | 'volume' | 'secret';
  /** `shop`, `shop/api`, `shop/api/api.example.com`, `shop/bob@example.com`, `shop/orders` (a database), `shop/api/orders` (an attachment), `shop/api/uploads` (a volume, by its label or its name), `shop/api/API_KEY` (a secret reference). */
  key: string;
  /** missing: in the file, not here. extra: here, not in the file. changed: both, different. */
  change: 'missing' | 'extra' | 'changed';
  fields?: Array<{ field: string; desired: unknown; actual: unknown }>;
}

/** What applying does for one difference. `extra` items get no step: applying never deletes. */
export interface GitopsPlanStep {
  /** `create project shop`, `update service shop/api`, `attach orders to shop/api as DATABASE_URL`. */
  item: string;
  kind: GitopsDriftItem['kind'];
  /** create: something absent is made. update: managed fields of something present are set. attach / reattach: a service gets a database's connection string (reattach: under another alias). */
  action: 'create' | 'update' | 'attach' | 'reattach';
  /** The values the step writes. The file holds no secret, so neither does this. */
  change: Record<string, unknown>;
  /** Known before anything runs: why apply will not attempt the step (what the file asks cannot be had). */
  refusal?: string;
}

export interface GitopsApplyStep extends GitopsPlanStep {
  ok: boolean;
  /** A step that was attempted and refused by the route it went through. */
  error?: string;
}

export interface GitopsPlan {
  steps: GitopsPlanStep[];
  /** The drift the plan was made from. */
  check: GitopsCheck;
}

export interface GitopsCheck {
  at: string;
  /** The commit the file was read at. */
  commit: string | null;
  error: string | null;
  drift: GitopsDriftItem[];
}

export interface GitopsView {
  config: GitopsConfig | null;
  lastCheck: GitopsCheck | null;
}
