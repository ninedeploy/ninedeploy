/**
 * r690 — the authorization matrix: EVERY route the real app registers, called
 * as every kind of caller, against a real migrated SQLite.
 *
 * Three audits found the same defect class over and over: one route letting a
 * caller reach another tenant's row, or do more than their workspace role
 * allows. Per-route tests only guard the routes someone remembered to test.
 * This file instead boots the REAL `buildApp()` (every side-effecting plugin
 * stubbed, no Docker/shell/network), collects the live route table through an
 * `onRoute` hook, and requires every route to carry a classification in
 * `MATRIX` below — a new route without one fails `classifies every route`.
 *
 * For each classified route it checks:
 *   • anonymous callers are refused (unless the route is public/token-gated);
 *   • cross-tenant: every workspace-B identity (owner…viewer) and an outsider
 *     with no seat, calling with workspace A's ids, get 403/404 — never 2xx,
 *     never 5xx — and the database is row-for-row unchanged;
 *   • mixed ids: workspace B's owner naming B's parent with A's child
 *     (`/services/<B>/deploys/<A>`), and B's resource with A's ids in the
 *     body (attach A's database to B's service), is refused and changes
 *     nothing;
 *   • role floor: every workspace-A role below the classified floor is
 *     refused without a write; the identity AT the floor gets past authz;
 *   • no B-side 2xx response ever contains workspace A's marker string.
 *
 * Fixtures: every route gets its OWN freshly seeded workspaces (all four
 * roles seated in each), so a destructive route can never take another
 * route's fixture down with it.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DB } from '@ninedeploy/db';

// ── hermetic boot: nothing may reach Docker, a shell, the network or a timer ──
const hoisted = vi.hoisted(() => {
  const fp = (fn: (f: unknown) => Promise<void>, name: string) =>
    Object.assign(fn, { [Symbol.for('skip-override')]: true, [Symbol.for('fastify.display-name')]: name });
  /** Managed docker volumes the fake `docker volume ls` reports. */
  const volumes = new Set<string>();
  /**
   * Side effects outside the database a request ATTEMPTED (every stub below
   * records itself before failing): a docker/git/agent/mail/HTTP call made on
   * behalf of a caller who should have been refused is as much a breach as a
   * row write, even when the stub then fails it into a 4xx.
   */
  const effects: string[] = [];
  /** Every route the real app registers, collected by an onRoute hook on the real factory. */
  const routes: Array<{ method: string | string[]; url: string; websocket?: boolean }> = [];
  return { fp, volumes, routes, effects };
});
const noop = (name: string) => ({ default: hoisted.fp(async () => undefined, name) });
// 0.16.1: the host-address route would start a host-network container.
vi.mock('../src/lib/hostAddresses.js', () => ({ listHostAddresses: async () => [], parseIpAddr: () => [], resetHostAddressCache: () => undefined }));
vi.mock('../src/plugins/worker.js', () => noop('ninedeploy-worker'));
vi.mock('../src/plugins/traefik.js', () => noop('ninedeploy-traefik'));
vi.mock('../src/plugins/backupScheduler.js', () => noop('authz-backups'));
vi.mock('../src/plugins/runtimeState.js', () => noop('authz-runtime'));
vi.mock('../src/plugins/primaryRecovery.js', () => noop('authz-primary-recovery'));
vi.mock('../src/plugins/nodeLifecycle.js', () => noop('authz-node-lifecycle'));
vi.mock('../src/plugins/swarmRecovery.js', () => noop('authz-swarm-recovery'));
vi.mock('../src/plugins/fanoutRecovery.js', () => noop('authz-fanout-recovery'));
vi.mock('../src/plugins/autoUpdateScheduler.js', () => noop('authz-autoupdate'));
vi.mock('../src/plugins/githubRunnerScheduler.js', () => noop('authz-github-runners'));
vi.mock('../src/plugins/cloudNodeScheduler.js', () => noop('authz-cloud-nodes'));
vi.mock('../src/plugins/imageScanScheduler.js', () => noop('authz-image-scans'));
vi.mock('../src/plugins/gitopsScheduler.js', () => noop('authz-gitops'));
vi.mock('../src/plugins/sharedCertificateSync.js', () => noop('authz-shared-certificates'));
vi.mock('../src/plugins/restartLimiter.js', () => noop('authz-restart-limit'));
// X2: the Git polling tick (git, timers).
vi.mock('../src/plugins/gitPoller.js', () => noop('authz-git-poll'));
vi.mock('../src/plugins/housekeeping.js', () => noop('authz-housekeeping'));
vi.mock('../src/plugins/logShipper.js', () => noop('authz-logshipper'));
vi.mock('../src/plugins/jobScheduler.js', () => noop('authz-jobs'));
vi.mock('../src/plugins/panelBackupScheduler.js', () => noop('authz-panel-backup'));
// Deploy feedback to GitHub (0.13) listens on the kernel bus; it calls GitHub, never the database for a caller.
vi.mock('../src/plugins/githubFeedback.js', () => noop('authz-github-feedback'));
// 0.14: public-database sidecar reconcile (docker) and import boot recovery / expiry sweep (timers).
vi.mock('../src/plugins/publicDatabaseAccess.js', () => noop('authz-public-db-access'));
vi.mock('../src/plugins/databaseImports.js', () => noop('authz-database-imports'));
// N07: boot recovery for moves with data (settings rows of the previous process).
vi.mock('../src/plugins/serviceMoveRecovery.js', () => noop('authz-move-recovery'));
// 0.15: terminal boot recovery / reaper (docker: helper containers) and the traffic log tailer (timers, files).
vi.mock('../src/plugins/terminals.js', () => noop('authz-terminals'));
vi.mock('../src/plugins/trafficAnalytics.js', () => noop('authz-traffic-analytics'));
// Multi-node: the node database status loop (agent calls, timers).
vi.mock('../src/plugins/nodeDatabases.js', () => noop('authz-node-databases'));
vi.mock('../src/plugins/staticFiles.js', () => noop('authz-static'));
// The limiter is not under test, and ~4k requests from one address trip it.
vi.mock('../src/plugins/rateLimit.js', () => noop('authz-ratelimit'));
vi.mock('../src/plugins/collector.js', () => ({
  default: hoisted.fp(async (f) => {
    // Every container "exists" with live stats, so a stats route that forgets
    // to filter by tenant shows the other tenant's names (caught by MARK_A).
    const stat = { cpuPct: 1, memBytes: 1024, memLimitBytes: 0 };
    const containers = { get: () => stat, has: () => true, size: 0, [Symbol.iterator]: function* () {} };
    (f as { decorate: (n: string, v: unknown) => void }).decorate('stats', { raw: () => ({ containers, host: null }) });
  }, 'ninedeploy-collector'),
}));
// simple-git and nodemailer live in node_modules, which a node:child_process
// mock does not reach: stub them at the package boundary.
vi.mock('simple-git', () => {
  const git = (): unknown =>
    new Proxy(() => undefined, {
      get: (_t, k) => {
        if (k !== 'then') return git();
        hoisted.effects.push('git');
        return (_ok: unknown, fail: (e: Error) => void) => fail(new Error('git disabled in authz matrix'));
      },
      apply: () => git(),
    });
  return { simpleGit: () => git(), default: () => git() };
});
vi.mock('nodemailer', () => {
  const createTransport = () => ({
    sendMail: async () => {
      hoisted.effects.push('mail');
      throw new Error('mail disabled in authz matrix');
    },
    verify: async () => {
      throw new Error('mail disabled in authz matrix');
    },
  });
  return { createTransport, default: { createTransport } };
});
vi.mock('../src/lib/agentClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/agentClient.js')>()),
  agentOp: vi.fn(async (..._a: unknown[]) => {
    hoisted.effects.push(`agent ${String(_a[1] ?? '')}`);
    throw new Error('agent disabled in authz matrix');
  }),
  agentPing: vi.fn(async () => {
    throw new Error('agent disabled in authz matrix');
  }),
}));
// Every name resolves to a TEST-NET address: egress guards decide, nothing connects.
vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>();
  const stub = {
    lookup: vi.fn(async (_h: string, o?: { all?: boolean }) =>
      o?.all ? [{ address: '203.0.113.10', family: 4 }] : { address: '203.0.113.10', family: 4 },
    ),
    resolve4: vi.fn(async () => ['203.0.113.10']),
    resolve6: vi.fn(async () => []),
    resolveTxt: vi.fn(async () => []),
  };
  return { ...actual, ...stub, default: { ...actual, ...stub } };
});
vi.mock('pm2', () => ({ default: { connect: vi.fn((cb: (e: Error) => void) => cb(new Error('pm2 disabled'))) } }));
// This suite removes sleep at the exec boundary. Real acknowledgement polling
// would spin for 15 wall-clock seconds and accumulate millions of mock calls.
// Refuse the external proxy acknowledgement immediately, recording the effect
// so unauthorized callers are still required to reach neither Docker nor this seam.
vi.mock('../src/lib/proxyRoutingAck.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/proxyRoutingAck.js')>();
  return { ...actual, confirmProxyRouting: vi.fn(async () => {
    hoisted.effects.push('proxy acknowledgement');
    throw new actual.ProxyRoutingUnconfirmed('proxy unavailable in authz matrix');
  }) };
});
vi.mock('../src/lib/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/exec.js')>()),
  capture: vi.fn(async (cmd: string, args: string[]) => {
    // The managed-volume listing is the one host READ access decisions consult.
    if (cmd === 'docker' && args[0] === 'volume' && args[1] === 'ls') return [...hoisted.volumes].join('\n');
    hoisted.effects.push(`${cmd} ${args.slice(0, 2).join(' ')}`);
    throw new Error('exec disabled in authz matrix');
  }),
  run: vi.fn(async (cmd: string, args: string[]) => {
    hoisted.effects.push(`${cmd} ${args.slice(0, 2).join(' ')}`);
    throw new Error('exec disabled in authz matrix');
  }),
  sleep: vi.fn(async () => undefined),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const fake = (cmd?: unknown) => {
    hoisted.effects.push(`spawn ${String(cmd)}`);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      pid: undefined,
      kill: () => true,
      unref: () => undefined,
    });
    setImmediate(() => {
      if (child.listenerCount('error') > 0) {
        child.emit('error', Object.assign(new Error('spawn disabled in authz matrix'), { code: 'ENOENT' }));
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 127, null);
      child.emit('exit', 127, null);
    });
    return child;
  };
  const cbFake = (...args: unknown[]) => {
    const cb = args.find((a) => typeof a === 'function') as ((e: Error) => void) | undefined;
    setImmediate(() => cb?.(new Error('exec disabled in authz matrix')));
    return fake();
  };
  const sync = () => {
    throw new Error('exec disabled in authz matrix');
  };
  const mod = { ...actual, spawn: fake, fork: fake, exec: cbFake, execFile: cbFake, execSync: sync, execFileSync: sync, spawnSync: sync };
  return { ...mod, default: mod };
});
vi.mock('fastify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fastify')>();
  const factory = actual.default as unknown as (o: unknown) => FastifyInstance;
  const wrapped = (opts: unknown) => {
    const inst = factory(opts);
    inst.addHook('onRoute', (r) => {
      hoisted.routes.push({ method: r.method as string | string[], url: r.url, websocket: (r as { websocket?: boolean }).websocket });
    });
    return inst;
  };
  return { ...actual, default: Object.assign(wrapped, actual.default) };
});

// ── identities ───────────────────────────────────────────────────────────
const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
type Role = (typeof ROLES)[number];
// ── 0.15 T5 access grants: extra identities ──
// Grant-only identities (a user with grants and no seat, e.g. `guestA`). Each
// is created in beforeAll, after the seated ones; `seedGrants` below gives it
// its grants in every freshly seeded workspace.
//   guestA — no seat anywhere; a `member` project grant on every seeded A's
//            project (which links A's two services and holds A's database).
const EXTRA_IDENTITIES = ['guestA'] as const;
// ── end 0.15 T5 ──
type ExtraIdentity = (typeof EXTRA_IDENTITIES)[number];
type Who = `${Role}A` | `${Role}B` | 'outsider' | 'leaverA' | 'operator' | 'anon' | ExtraIdentity;
type Named = Exclude<Who, 'anon'>;
/**
 * Everyone who must get nothing from workspace A: every B role, a user with
 * no seat at all, and `leaverA` — who CREATED A's services and databases
 * (`ownerUserId`) and has since been removed from the workspace.
 */
const OTHERS: Who[] = ['outsider', 'leaverA', 'ownerB', 'adminB', 'memberB', 'viewerB'];
const ids = {} as Record<Named, number>;

/** Markers: no B-side response may ever contain A's. */
const MARK_A = 'qxalpha';
const MARK_B = 'qxbravo';
/** In every secret value (secret env, webhook secret, database password): no viewer or member may read it. */
const SECRET = 'zzsecret';

// ── fixtures ─────────────────────────────────────────────────────────────
/** Ids of one freshly seeded workspace and one of every resource in it. */
interface Res {
  n: number;
  ws: number;
  owner: number;
  project: number;
  environment: number;
  label: number;
  service: number;
  service2: number;
  deployment: number;
  domain: number;
  envVar: number;
  projectEnvVar: number;
  previewEnvVar: number;
  webhook: number;
  job: number;
  database: number;
  backup: number;
  dbAttachment: number;
  volAttachment: number;
  volumeName: string;
  invitation: number;
  /** A plain member's seat (not one of the four test identities). */
  member: number;
  scimToken: number;
  scimSecret: string;
  alert: number;
  session: number;
  apiToken: number;
  passkey: number;
  logDrain: number;
  transferToken: string;
  inviteToken: string;
  serviceSlug: string;
  /** A user seated in the workspace that user-targeting routes act on. */
  victim: number;
  victimEmail: string;
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-authz-'));
let app: FastifyInstance;
let db: DB;
let S: typeof import('@ninedeploy/db');
let crypto: typeof import('../src/lib/crypto.js');
let signAccessToken: typeof import('../src/lib/jwt.js').signAccessToken;
let seq = 0;
/** Workspace B's fixture — shared: nothing any case does may change it. */
let B: Res;

// ── 0.15 T5 access grants: per-seed hook ──
/**
 * Extra rows for each freshly seeded workspace (`id` is its id block, see `seed`).
 * Workspace A: guestA's `member` grant on A's project (grant id = `id`, the
 * `:grantId` the grant routes are called with). Workspace B: a `viewer` grant
 * for B's viewer on B's project (no elevation), so B holds a grant row of its own.
 */
async function seedGrants(side: 'A' | 'B', id: number): Promise<void> {
  const userId = side === 'A' ? ids.guestA : ids.viewerB;
  const role = side === 'A' ? 'member' : 'viewer';
  await db.insert(S.accessGrants).values({ id, workspaceId: id, userId, projectId: id, targetKey: `p:${id}`, role, createdByUserId: ids[`owner${side}`] });
}
// ── end 0.15 T5 ──

/**
 * Seed one workspace with one of everything, in ONE batch (one transaction).
 * Ids are assigned here — `10_000 × n` per table — so no insert waits on
 * another's `returning()`; rows a request creates get `max(id) + 1`, which
 * the next seed's block never reaches.
 */
async function seed(side: 'A' | 'B'): Promise<Res> {
  const n = ++seq;
  const id = n * 10_000;
  const mark = side === 'A' ? MARK_A : MARK_B;
  const owner = ids[`owner${side}`];
  const creator = side === 'A' ? ids.leaverA : owner;
  const future = new Date(Date.now() + 86_400_000);
  const serviceSlug = `${mark}-svc-${n}`;
  const dbSlug = `${mark}-db-${n}`;
  const volumeName = `nd-svc-${serviceSlug}-data`;
  const backupPath = path.join(tmp, 'backups', `${mark}-${n}.sql.gz`);
  const victimEmail = `victim-${n}@${mark}.test`;
  const inviteToken = `${mark}-invite-${n}-${'0'.repeat(32)}`;
  const transferToken = `${mark}-transfer-${n}-${'0'.repeat(32)}`;
  const scimSecret = `${mark}-scim-${n}`;
  hoisted.volumes.add(volumeName);
  hoisted.volumes.add(`nd-db-${dbSlug}-data`);
  writeFileSync(path.join(tmp, 'logs', `${id}.log`), `${mark} build log\n`);
  writeFileSync(backupPath, `${mark} dump`);
  const service = (sid: number, slug: string) => ({
    id: sid,
    ownerUserId: creator,
    name: slug,
    slug,
    type: 'docker' as const,
    image: 'nginx:alpine',
    port: 80,
    status: 'running' as const,
    runtimeId: `nd-app-${slug}`,
    environmentId: id,
  });
  const links = (sid: number) => [
    db.insert(S.serviceWorkspaces).values({ serviceId: sid, workspaceId: id }),
    db.insert(S.serviceProjects).values({ serviceId: sid, projectId: id }),
    db.insert(S.serviceLabels).values({ serviceId: sid, labelId: id }),
    db.insert(S.buildConfigs).values({ id: sid, serviceId: sid }),
  ];
  await db.batch([
    db.insert(S.workspaces).values({ id, name: `${mark} team ${n}`, slug: `${mark}-${n}`, ownerId: owner }),
    db.insert(S.workspaceMembers).values(ROLES.map((role, i) => ({ id: id + i, workspaceId: id, userId: ids[`${role}${side}`], role }))),
    db.insert(S.users).values({ id, email: victimEmail, passwordHash: 'x', name: `${mark}-victim-${n}` }),
    db.insert(S.workspaceMembers).values({ id: id + 9, workspaceId: id, userId: id, role: 'member' }),
    db.insert(S.projects).values({ id, workspaceId: id, name: `${mark}-proj-${n}`, slug: `${mark}-proj-${n}` }),
    db.insert(S.environments).values({ id, workspaceId: id, name: `${mark}-env-${n}`, slug: `${mark}-env-${n}` }),
    db.insert(S.labels).values({ id, workspaceId: id, name: `${mark}-label-${n}` }),
    db.insert(S.services).values([service(id, serviceSlug), service(id + 1, `${serviceSlug}-b`)]),
    ...links(id),
    ...links(id + 1),
    db.insert(S.deployments).values([
      { id, serviceId: id, status: 'running', commitSha: 'a'.repeat(40), message: `${mark} deploy` },
      // A queued deploy, so the global queue has A rows to leak.
      { id: id + 1, serviceId: id + 1, status: 'queued', message: `${mark} queued` },
    ]),
    db.insert(S.domains).values({ id, serviceId: id, hostname: `${mark}-${n}.example.test`, status: 'active' }),
    db.insert(S.envVars).values([
      { id, serviceId: id, scope: 'service', scopeKey: id, key: `${mark.toUpperCase()}_KEY`, valueEncrypted: crypto.encrypt(`${mark}-${SECRET}-env`) },
      { id: id + 1, serviceId: null, scope: 'project', scopeKey: id, key: `${mark.toUpperCase()}_PKEY`, valueEncrypted: crypto.encrypt(`${mark}-${SECRET}-penv`) },
    ]),
    // 0.12 preview-only env: a secret value only an admin-tier reader may see.
    db.insert(S.previewEnvVars).values({ id, serviceId: id, key: `${mark.toUpperCase()}_VKEY`, valueEncrypted: crypto.encrypt(`${mark}-${SECRET}-venv`), isSecret: true }),
    db.insert(S.webhooks).values({ id, serviceId: id, branch: 'main', secretEncrypted: crypto.encrypt(`${mark}-${SECRET}-hook`) }),
    db.insert(S.scheduledJobs).values({ id, serviceId: id, name: `${mark}-job-${n}`, cron: '0 3 * * *', kind: 'deploy' }),
    db.insert(S.jobRuns).values({ id, jobId: id, status: 'completed', output: `${mark} run` }),
    db.insert(S.databases).values({
      id,
      projectId: id,
      ownerUserId: creator,
      name: dbSlug,
      slug: dbSlug,
      engine: 'postgres',
      status: 'running',
      containerName: `nd-db-${dbSlug}`,
      internalHost: `nd-db-${dbSlug}`,
      internalPort: 5432,
      username: 'app',
      dbName: 'app',
      volumeName: `nd-db-${dbSlug}-data`,
      passwordEncrypted: crypto.encrypt(`${mark}-${SECRET}-dbpass`),
    }),
    db.insert(S.backups).values({ id, databaseId: id, scope: 'db', status: 'completed', path: backupPath, sizeBytes: 9 }),
    db.insert(S.backupDrills).values({ id, databaseId: id, backupId: id, status: 'passed', engine: 'postgres' }),
    db.insert(S.databaseAttachments).values({ id, serviceId: id, databaseId: id, envAlias: 'DATABASE' }),
    db.insert(S.serviceVolumeAttachments).values({ id, serviceId: id, volumeName, containerPath: '/data' }),
    db.insert(S.workspaceInvitations).values({
      id,
      workspaceId: id,
      email: `invitee-${n}@${mark}.test`,
      role: 'member',
      token: crypto.sha256(inviteToken),
      invitedByUserId: owner,
      expiresAt: future,
    }),
    db.insert(S.scimTokens).values({ id, name: `${mark}-idp-${n}`, tokenHash: crypto.sha256(scimSecret), workspaceId: id }),
    db.insert(S.emailTemplateOverrides).values({ id, workspaceId: id, name: 'workspace-invitation', subject: `${mark} subject`, text: `${mark} {{acceptUrl}}` }),
    db.insert(S.alertRules).values({ id, serviceId: id, name: `${mark}-alert-${n}`, metric: 'cpu', threshold: 90 }),
    db.insert(S.sessions).values({ id, userId: owner, jti: `${mark}-jti-${n}`, expiresAt: future }),
    db.insert(S.apiTokens).values({ id, userId: owner, name: `${mark}-tok-${n}`, hash: crypto.sha256(`${mark}-api-${n}`) }),
    db.insert(S.webauthnCredentials).values({ id, userId: owner, credentialId: `${mark}-cred-${n}`, publicKey: 'x', name: `${mark}-key` }),
    db.insert(S.logDrains).values({ id, name: `${mark}-drain-${n}`, url: 'https://logs.example.test/in', serviceId: id }),
    db.insert(S.domainTransfers).values({
      id,
      domainId: id,
      sourceUserId: owner,
      targetEmail: `target-${n}@${mark}.test`,
      tokenSha256: crypto.sha256(transferToken),
      expiresAt: future.getTime(),
    }),
  ]);
  await seedGrants(side, id);
  return {
    n,
    ws: id,
    owner,
    project: id,
    environment: id,
    label: id,
    service: id,
    service2: id + 1,
    deployment: id,
    domain: id,
    envVar: id,
    projectEnvVar: id + 1,
    previewEnvVar: id,
    webhook: id,
    job: id,
    database: id,
    backup: id,
    dbAttachment: id,
    volAttachment: id,
    volumeName,
    invitation: id,
    member: id + 9,
    scimToken: id,
    scimSecret,
    alert: id,
    session: id,
    apiToken: id,
    passkey: id,
    logDrain: id,
    transferToken,
    inviteToken,
    serviceSlug,
    victim: id,
    victimEmail,
  };
}

/** Which seeded value a path parameter names, decided by the URL around it. */
function paramValue(url: string, param: string, r: Res): string {
  const at = (prefix: string) => url.startsWith(prefix);
  switch (param) {
    case 'depId':
      return String(r.deployment);
    case 'domainId':
      return String(r.domain);
    case 'varId':
      return String(at('/v1/projects') ? r.projectEnvVar : url.includes('/env/preview/') ? r.previewEnvVar : r.envVar);
    case 'hookId':
      return String(r.webhook);
    case 'hookKey':
      // No App is seeded: an unknown key must 404 before any signature work.
      return 'zz0000000000000000000000000000zz';
    case 'jobId':
      return String(r.job);
    // R5 CI: no runner or attempt is seeded; callers below the floor must be refused before any lookup.
    case 'runnerId':
    case 'attemptId':
      return '999999';
    case 'number':
      return '1';
    case 'attId':
      return String(url.includes('/volumes/') ? r.volAttachment : r.dbAttachment);
    case 'bid':
      return String(r.backup);
    case 'inviteId':
      return String(r.invitation);
    case 'memberId':
      return String(r.member);
    case 'wid':
      return String(r.ws);
    case 'projectId':
      return String(r.project);
    case 'name':
      if (at('/v1/workspaces')) return 'workspace-invitation';
      if (at('/v1/volumes')) return r.volumeName;
      if (at('/v1/networks')) return `nd-svc-${r.serviceSlug}`;
      return 'zz-name';
    case 'container':
      return `nd-app-${r.serviceSlug}`;
    // G1.7 registry webhook: the matrix service, with no hook minted (404 at every role).
    case 'serviceId':
      return String(r.service);
    case 'serverId':
      // No node is seeded; forbidden callers must be refused before lookup.
      return '999999';
    case 'issueId':
      // G5.4: no error issue is seeded; the floor is checked before the lookup.
      return '999999';
    case 'recoveryId':
    case 'drillId':
      // R3: no drill is seeded; the database's floor is checked before the lookup.
      return '999999';
    case 'token':
      return at('/v1/invitations') ? r.inviteToken : r.transferToken;
    case 'slug':
      return 'zz-provider';
    case 'key':
      return 'zz.key';
    case 'stack':
      return 'zz-stack';
    // ── 0.14 T4 database import ── (no import row is seeded: every import id is unknown)
    case 'importId':
      return '999999';
    // O2: no upgrade row is seeded.
    case 'upgradeId':
      return '999999';
    case 'index':
      return '0';
    // ── end 0.14 T4 ──
    // ── 0.15 T2a terminals ── (no session row is seeded: `:id` under /v1/terminals is unknown)
    // ── end 0.15 T2a ──
    // ── 0.15 T5 access grants ── (e.g. `:grantId`)
    case 'grantId':
      // seedGrants gives each workspace's grant its id block, like every other row.
      return String(r.ws);
    // ── end 0.15 T5 ──
    // 0.16 multi-node: each task maps its new path parameters in its block.
    // (`:id` under /v1/deployments is mapped in the `id` table below.)
    // ── 0.16 T2 agent transport ──
    // ── end 0.16 T2 ──
    // ── 0.16 T3 node builds and private clones ──
    // ── end 0.16 T3 ──
    // ── 0.16 T4 build placement ──
    // ── end 0.16 T4 ──
    // ── 0.16 T5 node volumes ──
    // ── end 0.16 T5 ──
    // ── 0.16 T6 node databases ──
    // ── end 0.16 T6 ──
    // ── 0.16 T7 swarm ──
    // ── end 0.16 T7 ──
    // 0.16.1 status badge: an unminted token (the route answers a 404 badge).
    case 'badge':
      return 'zzbadge.svg';
    // 0.16.1 IP inventory: an address the faked host does not have.
    case 'ip':
      return '198.51.100.250';
    // 0.16.3 file mounts: no file is seeded (the write route makes its own).
    case 'fileId':
      return '999999';
    // N16: a kind of the inventory; the id after it is unknown (no credential 999999 is seeded).
    case 'kind':
      return 'api_token';
    case '*':
      return '';
    case 'id': {
      const table: Array<[string, string]> = [
        ['/v1/services', 'service'],
        ['/v1/ai/services', 'service'],
        ['/v1/databases', 'database'],
        ['/v1/projects', 'project'],
        ['/v1/workspaces', 'ws'],
        ['/v1/labels', 'label'],
        ['/v1/environments', 'environment'],
        ['/v1/alerts', 'alert'],
        ['/v1/domains', 'domain'],
        ['/v1/scim/tokens', 'scimToken'],
        ['/v1/auth/sessions', 'session'],
        ['/v1/auth/tokens', 'apiToken'],
        ['/v1/auth/passkey', 'passkey'],
        ['/v1/users', 'victim'],
        ['/v1/hooks', 'webhook'],
        ['/v1/log-drains', 'logDrain'],
        ['/scim/v2/Users', 'victim'],
        ['/v1/templates/community', '=zz-template'],
        ['/v1/templates', '=pocketbase'],
        ['/v1/plugins', '=notifications-dispatcher'],
        // 0.16 T4: GET /v1/deployments/:id/image-transfers names a deployment.
        ['/v1/deployments', 'deployment'],
      ];
      for (const [prefix, key] of table) {
        if (!at(prefix)) continue;
        return key.startsWith('=') ? key.slice(1) : String(r[key as keyof Res]);
      }
      return '999999';
    }
    default:
      throw new Error(`unmapped path parameter :${param} in ${url}`);
  }
}

const PARAM = /:([A-Za-z]+)|\*/g;
const paramCount = (url: string) => [...url.matchAll(PARAM)].filter((m) => m[1]).length;

/** Fill a route's parameters: the first from `parent`, the rest from `child`. */
function fill(url: string, parent: Res, child: Res = parent): string {
  let i = 0;
  return url.replace(PARAM, (_m, p: string | undefined) => paramValue(url, p ?? '*', i++ === 0 ? parent : child));
}

// ── classification ───────────────────────────────────────────────────────
/**
 * The minimum a caller needs, as the code enforces it:
 *   public    — no credential at all
 *   token     — no session needed; a secret in the URL/body/header/cookie is the credential
 *   self      — any signed-in user, acting only on their own account
 *   authed    — any signed-in user; list routes filter to what the caller may see
 *   viewer…owner — that workspace role on the resource (or its workspace)
 *   operator  — `users.is_instance_operator`
 *   scim      — a workspace SCIM bearer token
 */
type Floor = 'public' | 'token' | 'self' | 'authed' | Role | 'operator' | 'scim';
interface Rule {
  floor: Floor;
  /** Request body, built from the resource set the request targets. */
  body?: (r: Res) => unknown;
  /** Query string (without `?`). */
  query?: (r: Res) => string;
  /** Not exercised; the reason must say what covers it instead. */
  skip?: string;
  /** The at-floor call is not made (it would mutate state the whole file shares). */
  noPositive?: string;
  /** The at-floor call may 404 for a reason unrelated to access (missing catalog entry). */
  allow404?: string;
  /** Behaviour that is intentional but surprising — kept, and documented here. */
  note?: string;
  /** Extra statuses a mixed-ownership refusal may use (a 400 naming the bad body field). */
  mixedStatus?: number[];
}
const R = (floor: Floor, extra: Omit<Rule, 'floor'> = {}): Rule => ({ floor, ...extra });
const OP = R('operator');
const uniq = (r: Res, what: string) => `${what}-${r.n}-${++seq}`;

export const MATRIX: Record<string, Rule> = {
  // ── public & token-gated ──
  'GET /health': R('public'),
  'GET /v1/about': R('public'),
  'POST /v1/setup': R('public'),
  'GET /v1/auth/status': R('public'),
  'POST /v1/auth/login': R('public'),
  'POST /v1/auth/register': R('public'),
  'POST /v1/auth/refresh': R('public'),
  'POST /v1/auth/forgot-password': R('public'),
  'POST /v1/auth/reset-password': R('token'),
  'GET /v1/auth/oidc/providers/public': R('public'),
  'GET /v1/auth/saml/providers/public': R('public'),
  'GET /v1/auth/saml/:id/metadata': R('public', { allow404: 'no SAML provider is seeded; covered by test/samlLogin.test.ts' }),
  'GET /v1/auth/saml/:id/login': R('public', { allow404: 'no SAML provider is seeded; covered by test/samlLogin.test.ts' }),
  'POST /v1/auth/saml/:id/acs': R('public', { allow404: 'no SAML provider is seeded; covered by test/samlLogin.test.ts' }),
  'POST /v1/auth/saml/:id/link': R('self', { allow404: 'no SAML provider is seeded; covered by test/samlLogin.test.ts' }),
  'GET /v1/auth/oidc/:slug/login': R('public'),
  'GET /v1/auth/oidc/:slug/callback': R('token'),
  'POST /v1/auth/oidc/:slug/callback': R('token'),
  'POST /v1/auth/passkey/login/options': R('public'),
  'POST /v1/auth/passkey/login/verify': R('token'),
  'POST /v1/hooks/:id': R('token'),
  // 0.13: the GitHub App receiver — the App's webhook secret (HMAC) is the credential.
  'POST /v1/hooks/github-app/:hookKey': R('token'),
  'POST /v1/servers/announce': R('token'),
  'GET /v1/invitations/:token': R('token'),
  'POST /v1/invitations/:token/accept': R('token'),
  'GET /v1/domain-transfers/:token': R('token'),
  'POST /v1/domain-transfers/:token/accept': R('token', { body: (r) => ({ targetServiceId: r.service }) }),
  'POST /v1/domain-transfers/:token/cancel': R('token'),
  'ALL /v1/databases/:id/studio-proxy': R('token', { note: 'operator-minted, path-scoped studio cookie is the credential' }),
  'ALL /v1/databases/:id/studio-proxy/*': R('token', { note: 'operator-minted, path-scoped studio cookie is the credential' }),
  'GET /scim/v2/Schemas': R('public'),
  'GET /scim/v2/ServiceProviderConfig': R('public'),
  'GET /scim/v2/Users': R('scim'),
  'POST /scim/v2/Users': R('scim'),
  'GET /scim/v2/Users/:id': R('scim'),
  'PUT /scim/v2/Users/:id': R('scim'),
  'PATCH /scim/v2/Users/:id': R('scim'),
  'DELETE /scim/v2/Users/:id': R('scim'),

  // ── WebSockets (the only skips) ──
  'GET /v1/events': R('authed', { skip: 'WebSocket — feed narrowing is covered by test/events.test.ts' }),
  'GET /v1/services/:id/deploys/:depId/logs': R('viewer', { skip: 'WebSocket — covered by the log-stream cases in test/deploys.test.ts' }),
  'GET /v1/services/:id/exec': R('operator', { skip: 'WebSocket — covered by the exec cases in test/deploys.test.ts' }),
  'GET /v1/databases/:id/tunnel': R('admin', { skip: 'WebSocket — covered by test/databaseTunnel.test.ts' }),
  'GET /v1/services/:id/tunnel': R('admin', { skip: 'WebSocket — covered by test/serviceTunnel.test.ts' }),

  // ── own account ──
  'GET /v1/auth/me': R('self'),
  'GET /v1/auth/2fa/requirement': R('self'),
  'POST /v1/auth/logout': R('self'),
  'POST /v1/auth/password': R('self'),
  'POST /v1/auth/2fa/setup': R('self', { noPositive: 'step-up: needs the current password' }),
  'POST /v1/auth/2fa/enable': R('self'),
  'POST /v1/auth/2fa/disable': R('self'),
  'GET /v1/auth/2fa/recovery-codes': R('self'),
  'POST /v1/auth/2fa/recovery-codes': R('self', { noPositive: 'step-up and a live TOTP code' }),
  'GET /v1/auth/passkey': R('self'),
  'DELETE /v1/auth/passkey/:id': R('self'),
  'POST /v1/auth/passkey/register/options': R('self', { noPositive: 'step-up: needs the current password' }),
  'POST /v1/auth/passkey/register/verify': R('self'),
  'GET /v1/auth/sessions': R('self'),
  'DELETE /v1/auth/sessions/:id': R('self'),
  'GET /v1/auth/token': R('self'),
  'GET /v1/auth/tokens': R('self'),
  'POST /v1/auth/tokens': R('self', { body: () => ({ name: 'ci' }) }),
  'DELETE /v1/auth/tokens/:id': R('self'),
  'POST /v1/auth/oidc/:slug/link': R('self', { allow404: 'no OIDC provider is configured' }),

  // ── any signed-in user (lists filter by visibility) ──
  'GET /v1/services': R('authed'),
  'GET /v1/services/queue': R('authed'),
  'GET /v1/services/approvals': R('authed'),
  'GET /v1/databases': R('authed'),
  'GET /v1/projects': R('authed'),
  'GET /v1/workspaces': R('authed'),
  'POST /v1/workspaces': R('authed', { body: (r) => ({ name: uniq(r, 'team') }) }),
  'GET /v1/labels': R('authed'),
  'GET /v1/environments': R('authed'),
  'GET /v1/alerts': R('authed'),
  'GET /v1/backups': R('authed'),
  'GET /v1/dashboard': R('authed'),
  'GET /v1/onboarding': OP,
  'PUT /v1/onboarding/dismissed': R('operator', { body: () => ({ dismissed: false }) }),
  'GET /v1/domains': R('authed'),
  'GET /v1/topology': R('authed'),
  'GET /v1/stats': R('authed'),
  'GET /v1/env/search': R('authed', { query: () => `q=${MARK_A.toUpperCase()}` }),
  'GET /v1/menus': R('authed'),
  'GET /v1/plugins': R('authed'),
  'GET /v1/plugins/marketplace': R('authed'),
  'GET /v1/plugins/:id/inspect': R('authed', { allow404: 'built-in plugins are not inspectable' }),
  'GET /v1/templates': R('authed'),
  'GET /v1/templates/:id': R('authed'),
  'GET /v1/templates/community': R('authed'),
  'GET /v1/branding': R('authed'),
  'GET /v1/build-cache/stats': R('authed'),
  'GET /v1/domain-presets': R('authed'),
  'GET /v1/metric-history': R('authed'),
  'GET /v1/ai/config': R('authed'),
  'GET /v1/traefik': R('authed', { note: 'non-operators get container status only; routers/certs are operator-only' }),
  'POST /v1/insights': R('authed', {
    body: () => ({ repoUrl: 'https://github.com/example/app.git' }),
    note: 'r711: a "member" seat somewhere (or operator), as for POST /v1/services — the outsider gets 403 (rate-limited 10/min)',
  }),
  'GET /v1/sso/:name/login': R('authed', { note: 'documented in sso.ts: login/callback stay authentication-only' }),
  'GET /v1/sso/:name/callback': R('authed', { note: 'documented in sso.ts: login/callback stay authentication-only' }),
  'POST /v1/sso/:name/saml-callback': R('authed', { note: 'answers saml_unavailable to everyone' }),

  // ── workspaces ──
  'GET /v1/workspaces/:id': R('viewer'),
  'PATCH /v1/workspaces/:id': R('admin', { body: () => ({ description: 'renamed' }) }),
  'GET /v1/workspaces/:id/two-factor': R('viewer'),
  'PUT /v1/workspaces/:id/two-factor': R('admin', { body: () => ({ required: false }) }),
  // N17: any seat reads the limits; only an operator sets them.
  'GET /v1/workspaces/:id/limits': R('viewer'),
  'PATCH /v1/workspaces/:id/limits': R('operator', { body: () => ({ maxServices: 25 }) }),
  // N17: any seat reads the usage (and its CSV); the cost inside is an operator's — test/lib/workspaceUsage.test.ts.
  'GET /v1/workspaces/:id/usage': R('viewer'),
  'GET /v1/workspaces/:id/usage/download': R('viewer'),
  // N17: anyone reads what a new workspace starts with; only an operator sets it — test/workspaceDefaultLimits.test.ts.
  'GET /v1/workspaces/default-limits': R('authed'),
  'PATCH /v1/workspaces/default-limits': R('operator', { body: () => ({ maxServices: 25 }) }),
  'DELETE /v1/workspaces/:id': R('owner', {
    note: "its services lose their tags and become their creators' personal services; its projects' databases likewise",
  }),
  'GET /v1/workspaces/:id/invitations': R('admin'),
  'POST /v1/workspaces/:id/invitations': R('admin', { body: (r) => ({ email: `new-${r.n}-${++seq}@x.test`, role: 'member' }) }),
  'DELETE /v1/workspaces/:id/invitations/:inviteId': R('admin'),
  'POST /v1/workspaces/:id/members': R('admin', { body: () => ({ email: 'outsider@other.test', role: 'member' }) }),
  'PATCH /v1/workspaces/:id/members/:memberId': R('admin', { body: () => ({ role: 'viewer' }) }),
  'DELETE /v1/workspaces/:id/members/:memberId': R('admin'),
  'GET /v1/workspaces/:wid/email-templates': R('member'),
  'POST /v1/workspaces/:wid/email-templates/preview': R('member', { body: () => ({ name: 'workspace-invitation', vars: {} }) }),
  'PUT /v1/workspaces/:wid/email-templates/:name': R('admin', { body: () => ({ subject: 'Join', text: 'Join us: {{acceptUrl}}' }) }),
  'DELETE /v1/workspaces/:wid/email-templates/:name': R('admin'),

  // ── projects, labels, environments ──
  'POST /v1/projects': R('member', { body: (r) => ({ name: uniq(r, 'proj'), workspaceId: r.ws }) }),
  'PATCH /v1/projects/:id': R('admin', { body: (r) => ({ description: 'changed', workspaceId: r.ws }) }),
  'DELETE /v1/projects/:id': R('admin'),
  'GET /v1/projects/:id/env': R('viewer'),
  'POST /v1/projects/:id/env': R('member', { body: () => ({ key: 'NEW_KEY', value: 'v' }) }),
  'PATCH /v1/projects/:id/env/:varId': R('member', { body: () => ({ key: `${MARK_A.toUpperCase()}_PKEY`, value: 'v2' }) }),
  'DELETE /v1/projects/:id/env/:varId': R('member'),
  'POST /v1/labels': R('member', { body: (r) => ({ name: uniq(r, 'label'), workspaceId: r.ws }) }),
  'PATCH /v1/labels/:id': R('member', { body: () => ({ color: 'emerald' }) }),
  'DELETE /v1/labels/:id': R('member', { note: 'a member may delete a label every service in the workspace shares' }),
  'POST /v1/environments': R('member', { body: (r) => ({ name: uniq(r, 'env'), workspaceId: r.ws }) }),
  'PATCH /v1/environments/:id': R('member', { body: (r) => ({ name: uniq(r, 'env') }) }),
  'DELETE /v1/environments/:id': R('admin'),

  // ── services ──
  'POST /v1/services': R('member', {
    body: (r) => ({
      name: uniq(r, 'svc'),
      image: 'nginx:alpine',
      port: 80,
      tagWorkspaceIds: [r.ws],
      tagProjectIds: [r.project],
      tagLabelIds: [r.label],
      environmentId: r.environment,
    }),
  }),
  'GET /v1/services/:id': R('viewer'),
  'PATCH /v1/services/:id': R('member', { body: (r) => ({ healthPath: '/healthz', environmentId: r.environment }) }),
  'DELETE /v1/services/:id': R('admin', {
    note: 'the seated creator is the service owner, so a member who created a service may delete it (the RBAC doc table says admin)',
  }),
  'POST /v1/services/:id/clone': R('admin', { body: (r) => ({ name: uniq(r, 'clone') }) }),
  'GET /v1/services/:id/export': OP,
  'POST /v1/services/import': OP,
  'POST /v1/services/compose/preview': OP,
  'PATCH /v1/services/:id/limits': R('member', { body: () => ({ memLimitMb: 256 }) }),
  'POST /v1/services/:id/start': R('member'),
  'POST /v1/services/:id/stop': R('member'),
  'POST /v1/services/:id/restart': R('member'),
  'GET /v1/services/:id/lifecycle': R('viewer'),
  'POST /v1/services/:id/lifecycle/retry': R('member'),
  'GET /v1/services/:id/logs': R('viewer'),
  // N15: the past deployments whose runtime logs are kept — the same floor as the logs themselves.
  'GET /v1/services/:id/log-history': R('viewer'),
  'POST /v1/log-drains/search': R('member', { body: (r) => ({ query: 'error', serviceId: r.service }) }),
  'GET /v1/services/:id/metrics': R('viewer'),
  'POST /v1/services/:id/sticky-session': R('admin', { body: () => ({ enabled: true }) }),
  'GET /v1/services/:id/tags': R('viewer'),
  'GET /v1/services/:id/image-scan': R('viewer'),
  'GET /v1/services/:id/pending': R('viewer'),
  'GET /v1/services/:id/capabilities': R('viewer'),
  'GET /v1/services/:id/restart-limit': R('viewer'),
  'PUT /v1/services/:id/restart-limit': R('member', { body: () => ({ limit: null }) }),
  'GET /v1/services/:id/git-poll': R('viewer'),
  'PUT /v1/services/:id/git-poll': R('member', { body: () => ({ poll: null }) }),
  'GET /v1/services/:id/maintenance': R('viewer'),
  'PUT /v1/services/:id/maintenance': R('member', { body: () => ({ maintenance: null }) }),
  'GET /v1/services/:id/error-pages': R('viewer'),
  'GET /v1/services/:id/inline-dockerfile': R('member'),
  'PUT /v1/services/:id/inline-dockerfile': R('member', { body: () => ({ content: null }) }),
  'GET /v1/services/:id/move': R('operator'),
  'POST /v1/services/:id/move': R('operator', { body: () => ({ serverId: null }), allow404: 'the seeded service is not a stopped docker service with a data volume; covered by test/serviceMoveWithData.test.ts' }),
  'GET /v1/domains/:id/forward-auth': R('viewer'),
  'GET /v1/domains/:id/compose-route': R('viewer'),
  'PUT /v1/domains/:id/compose-route': R('member', { body: () => ({ route: null }), note: 'the matrix service is not a compose stack, so the at-floor call is a 400; covered by test/composeRoutes.test.ts' }),
  'PUT /v1/domains/:id/forward-auth': R('member', { body: () => ({ forwardAuth: null }) }),
  'POST /v1/forward-auth/grant': R('self', { body: () => ({ domainId: 999999, returnTo: 'https://x.example.com/', state: 'abcdefghijklmnopqrstuv' }), allow404: 'no domain is protected in the shared seed; the grant is covered by test/forwardAuth.test.ts' }),
  'PUT /v1/services/:id/error-pages': R('member', { body: () => ({ pages: {} }) }),
  'PUT /v1/services/:id/pending': R('member', { body: () => ({ healthPath: '/staged' }) }),
  'DELETE /v1/services/:id/pending': R('member'),
  'PUT /v1/services/:id/pending/staging': R('member', { body: () => ({ staging: false }) }),
  // Nothing is staged in the matrix: the at-floor call answers 409 nothing_pending.
  'POST /v1/services/:id/pending/apply': R('member', { body: () => ({}) }),
  // Scanning is off in the matrix: the at-floor call answers 409 image_scanning_off.
  'POST /v1/services/:id/image-scan': R('admin'),
  'PUT /v1/services/:id/tags': R('admin', {
    body: (r) => ({ workspaceIds: [r.ws], projectIds: [r.project], labelIds: [r.label] }),
  }),
  'GET /v1/services/:id/targets': R('viewer'),
  'GET /v1/services/:id/runtime-recovery': R('viewer'),
  'GET /v1/services/:id/node-preparations': R('viewer'),
  'GET /v1/services/:id/routing': R('viewer'),
  'POST /v1/services/:id/runtime-recovery': R('operator'),
  'GET /v1/services/:id/swarm/recovery': R('viewer'),
  'POST /v1/services/:id/swarm/recovery': R('operator'),
  'GET /v1/services/:id/targets/recovery': R('viewer'),
  'POST /v1/services/:id/targets/recovery': R('operator'),
  'PATCH /v1/services/:id/targets': R('operator', { body: () => ({ serverIds: [] }) }),
  'POST /v1/services/:id/manifest/apply': OP,
  'GET /v1/services/:id/insights': R('viewer'),
  'POST /v1/services/:id/insights/refresh': R('member'),
  'POST /v1/services/:id/promote': R('member', { body: (r) => ({ targetServiceId: r.service2 }) }),
  'GET /v1/services/:id/deploys': R('viewer'),
  'GET /v1/services/:id/deploys/migration-readiness': R('operator'),
  'POST /v1/services/:id/deploys': R('member', { body: () => ({}) }),
  'GET /v1/services/:id/source': R('viewer'),
  'GET /v1/services/:id/badge': R('member', { note: 'the badge URL is its credential, so even reading it needs a member seat' }),
  'POST /v1/services/:id/badge': R('member'),
  'DELETE /v1/services/:id/badge': R('member'),
  'GET /v1/services/:id/host-addresses': R('member'),
  'GET /v1/services/:id/deploy-hook': R('member', { note: 'the hook URL is its credential' }),
  'POST /v1/services/:id/deploy-hook': R('member'),
  'DELETE /v1/services/:id/deploy-hook': R('member'),
  'GET /v1/services/:id/registry-hook': R('member'),
  'POST /v1/services/:id/registry-hook': R('member'),
  'DELETE /v1/services/:id/registry-hook': R('member'),
  'GET /v1/services/:id/commit-status': R('member'),
  'PUT /v1/services/:id/commit-status': R('admin', { body: () => ({ enabled: false }) }),
  'POST /v1/registry-hooks/:serviceId/:token': R('token', { allow404: 'no hook is minted in the shared seed; the token path is covered by test/registryHooks.test.ts' }),
  'GET /v1/services/:id/files': R('viewer'),
  'GET /v1/services/:id/files/:fileId': R('member', { allow404: 'no file is seeded; reads are covered by test/serviceFiles.test.ts' }),
  'PUT /v1/services/:id/files': R('member', { body: () => ({ path: '/app/authz.conf', content: 'x' }) }),
  'DELETE /v1/services/:id/files/:fileId': R('member', { allow404: 'no file is seeded; deletes are covered by test/serviceFiles.test.ts' }),
  'POST /v1/deploy-hooks/:token': R('token', { allow404: 'no hook is minted in the shared seed; the token path is covered by test/deployHooks.test.ts' }),
  'GET /v1/badges/:badge': R('token', { allow404: 'no badge is minted in the shared seed; the token lookup is covered by test/badges.test.ts' }),
  'POST /v1/services/:id/source': R('member', {
    body: () => ({}),
    note: 'the matrix service has a source of its own, so the at-floor call is a 409 from the onRequest guard; archive handling is covered by test/sourceUpload.test.ts',
  }),
  'DELETE /v1/services/:id/deploys/:depId': R('admin'),
  'POST /v1/services/:id/deploys/bulk-delete': R('admin'),
  'POST /v1/services/:id/deploys/:depId/cancel': R('member'),
  'POST /v1/services/:id/deploys/:depId/rollback': R('member'),
  'GET /v1/services/:id/canary': R('viewer'),
  'GET /v1/services/:id/autoscale': R('viewer'),
  'GET /v1/services/:id/sizing': R('viewer'),
  'GET /v1/services/:id/sleep': R('viewer'),
  'POST /v1/services/:id/sleep': R('member', { allow404: 'the matrix service is not a running docker service with a domain, so the at-floor call is 400 cannot_sleep; covered by test/sleepRoutes.test.ts' }),
  'POST /v1/services/:id/wake': R('member', { allow404: 'the matrix service is not asleep, so the at-floor call is 400 not_asleep; covered by test/sleepRoutes.test.ts' }),
  'ALL /_nd/wake': R('public', { allow404: 'no domain routes the matrix host; covered by test/wakeRoutes.test.ts' }),
  'ALL /_nd/wake/*': R('public', { allow404: 'no domain routes the matrix host; covered by test/wakeRoutes.test.ts' }),
  'ALL /_nd/maintenance/:serviceId': R('public', { allow404: 'no domain routes the matrix host; covered by test/maintenance.test.ts' }),
  'ALL /_nd/maintenance/:serviceId/*': R('public', { allow404: 'no domain routes the matrix host; covered by test/maintenance.test.ts' }),
  'ALL /_nd/errors/:serviceId/:status': R('public', { allow404: 'no domain routes the matrix host; covered by test/maintenance.test.ts' }),
  'ALL /_nd/fa/verify/:domainId': R('public', { allow404: 'Traefik only; covered by test/forwardAuth.test.ts' }),
  'POST /api/:serviceId/envelope/': R('public', { allow404: 'DSN-key authenticated; covered by test/errorIngest.test.ts' }),
  'POST /api/:serviceId/store/': R('public', { allow404: 'DSN-key authenticated; covered by test/errorIngest.test.ts' }),
  'GET /v1/services/:id/errors': R('member'),
  'GET /v1/services/:id/errors/:issueId': R('member', { allow404: 'no issue is seeded; covered by test/errorIngest.test.ts' }),
  'PATCH /v1/services/:id/errors/:issueId': R('member', { body: () => ({ status: 'resolved' }), allow404: 'no issue is seeded; covered by test/errorIngest.test.ts' }),
  'GET /v1/services/:id/error-ingest': R('viewer'),
  'POST /v1/services/:id/error-ingest': R('member'),
  'DELETE /v1/services/:id/error-ingest': R('member'),
  'GET /v1/services/:id/source-maps': R('viewer'),
  'POST /v1/services/:id/source-maps': R('member', { body: () => ({ entries: [{ url: '/app/src/app.js', map: '{"version":3,"sources":["a.js"],"mappings":"AAAA"}' }] }) }),
  'POST /v1/services/:id/deploys/:depId/approve': R('admin', {
    allow404: 'the seeded deployment may not exist; with one, it is not waiting and the answer is 400 not_awaiting_approval (test/deployApprovals.test.ts)',
  }),
  'POST /v1/services/:id/deploys/:depId/reject': R('admin', {
    allow404: 'the seeded deployment may not exist; with one, it is not waiting and the answer is 400 not_awaiting_approval (test/deployApprovals.test.ts)',
  }),
  'POST /v1/services/:id/deploys/:depId/canary/promote': R('member', {
    allow404: 'the seeded deployment may not exist; with one, no canary runs and the answer is 400 no_canary (test/canaryRoutes.test.ts)',
  }),
  'GET /v1/services/:id/deploys/:depId/diff': R('viewer'),
  'GET /v1/services/:id/deploys/:depId/release': R('viewer'),
  'GET /v1/services/:id/deploys/:depId/logs/download': R('viewer'),
  'GET /v1/services/:id/domains': R('viewer'),
  'GET /v1/services/:id/domains/cutover': R('operator', { query: () => 'hostname=app.example.test' }),
  'POST /v1/services/:id/domains/cutover': R('operator', { body: () => ({ hostname: 'app.example.test' }) }),
  'POST /v1/services/:id/domains': R('member', { body: (r) => ({ hostname: `${uniq(r, 'new')}.example.test` }) }),
  'PATCH /v1/services/:id/domains/:domainId': R('member', { body: () => ({ ssl: true }) }),
  'DELETE /v1/services/:id/domains/:domainId': R('member'),
  'GET /v1/services/:id/domains/:domainId/dns': R('viewer'),
  'POST /v1/services/:id/domains/:domainId/verify': R('member'),
  'POST /v1/services/:id/domains/auto': R('member', {
    note: 'answers 409 while automatic URLs are off (the matrix default); test/autoUrl.test.ts covers the created path',
  }),
  'PATCH /v1/domains/:id': R('member', { body: () => ({ ssl: true }) }),
  'POST /v1/domains/:id/transfer': R('admin', { body: () => ({ targetEmail: 'someone@else.test' }) }),
  'GET /v1/services/:id/env': R('viewer'),
  'POST /v1/services/:id/env': R('member', { body: () => ({ key: 'NEW_KEY', value: 'v' }) }),
  'PATCH /v1/services/:id/env/:varId': R('member', { body: () => ({ key: `${MARK_A.toUpperCase()}_KEY`, value: 'v2' }) }),
  'DELETE /v1/services/:id/env/:varId': R('member'),
  'GET /v1/services/:id/env/export': R('admin'),
  'POST /v1/services/:id/env/import': R('member', { body: () => ({ content: 'IMPORTED=1' }) }),
  // 0.12 preview-only env: the same floors as the service env routes above.
  'GET /v1/services/:id/env/preview': R('viewer'),
  'POST /v1/services/:id/env/preview': R('member', { body: () => ({ key: 'NEW_PREVIEW_KEY', value: 'v' }) }),
  'PATCH /v1/services/:id/env/preview/:varId': R('member', { body: () => ({ key: `${MARK_A.toUpperCase()}_VKEY`, value: 'v2' }) }),
  'DELETE /v1/services/:id/env/preview/:varId': R('member'),
  'GET /v1/services/:id/attachments': R('viewer'),
  'POST /v1/services/:id/attachments': R('admin', { body: (r) => ({ databaseId: r.database, envAlias: 'OTHER_DB' }) }),
  'DELETE /v1/services/:id/attachments/:attId': R('member', { note: 'detaching is member; attaching needs admin on the database' }),
  'GET /v1/services/:id/volumes': R('viewer'),
  'POST /v1/services/:id/volumes': R('member', { body: (r) => ({ volumeName: r.volumeName, containerPath: '/shared' }) }),
  'PATCH /v1/services/:id/volumes/:attId': R('member', { body: () => ({ readOnly: true }) }),
  'DELETE /v1/services/:id/volumes/:attId': R('admin'),
  'POST /v1/services/:id/volumes/config-repair': R('member', { body: (r) => ({ filePath: 'config.php', attachmentId: r.volAttachment }) }),
  'GET /v1/services/:id/webhooks': R('viewer'),
  'POST /v1/services/:id/webhooks': R('admin', { body: () => ({ branch: 'main' }) }),
  'DELETE /v1/services/:id/webhooks/:hookId': R('admin'),
  // 0.13 GitHub App link: which credential clones the repo is the operator
  // source-attach gate (services.ts); the feedback toggles are service admin.
  'GET /v1/services/:id/github': R('viewer'),
  'PUT /v1/services/:id/github': OP,
  'PATCH /v1/services/:id/github/feedback': R('admin', {
    body: () => ({ reportStatus: true }),
    allow404: 'no GitHub link is seeded; test/modules/serviceGithub.test.ts covers the linked case',
  }),
  'POST /v1/services/:id/github/migrate': OP,
  'POST /v1/services/:id/github/finalize': OP,
  'DELETE /v1/services/:id/github': OP,
  'GET /v1/services/:id/jobs': R('viewer'),
  'POST /v1/services/:id/jobs': R('member', { body: (r) => ({ name: uniq(r, 'job'), cron: '0 4 * * *', kind: 'deploy' }) }),
  'PATCH /v1/services/:id/jobs/:jobId': R('member', { body: () => ({ enabled: false }) }),
  'DELETE /v1/services/:id/jobs/:jobId': R('member'),
  'POST /v1/services/:id/jobs/:jobId/run': R('member'),
  'GET /v1/services/:id/jobs/:jobId/runs': R('viewer'),
  // R5 CI: the pipeline names which service variables leave the panel (admin);
  // no CI job is seeded, so job routes 404 at their floor (test/modules/ci.test.ts drives them).
  'GET /v1/services/:id/ci': R('viewer'),
  'PUT /v1/services/:id/ci': R('admin', { body: () => ({ image: 'alpine:3.20', script: 'true' }) }),
  'DELETE /v1/services/:id/ci': R('admin'),
  'GET /v1/services/:id/ci/jobs': R('viewer'),
  'POST /v1/services/:id/ci/jobs': R('member', { body: () => ({}) }),
  'GET /v1/services/:id/ci/jobs/:jobId': R('viewer', { allow404: 'no CI job is seeded' }),
  'POST /v1/services/:id/ci/jobs/:jobId/approve': R('admin', { allow404: 'no CI job is seeded' }),
  'POST /v1/services/:id/ci/jobs/:jobId/cancel': R('member', { allow404: 'no CI job is seeded' }),
  'GET /v1/services/:id/ci/jobs/:jobId/attempts/:number/log': R('viewer', { allow404: 'no CI job is seeded' }),
  'GET /v1/ci/runners': OP,
  'POST /v1/ci/runners': R('operator', { body: (r) => ({ name: uniq(r, 'runner') }) }),
  'DELETE /v1/ci/runners/:runnerId': OP,
  'POST /v1/ci/runner/claim': R('token', { note: 'R5 runner token (ndrun_…), never a user credential; test/modules/ci.test.ts' }),
  'POST /v1/ci/runner/attempts/:attemptId/heartbeat': R('token', { note: 'R5 runner token plus the attempt lease' }),
  'POST /v1/ci/runner/attempts/:attemptId/log': R('token', { note: 'R5 runner token plus the attempt lease' }),
  'POST /v1/ci/runner/attempts/:attemptId/finish': R('token', { note: 'R5 runner token plus the attempt lease' }),
  'GET /v1/ci/runner/attempts/:attemptId/source': R('token', { note: 'R5 runner token plus the attempt lease' }),
  'POST /v1/ai/services/:id/deploys/:depId/diagnose': R('operator', {
    note: 'operator by default; the AI allowlist setting opens it to named workspaces',
  }),
  'POST /v1/ai/suggest-manifest': R('operator', { note: 'operator by default; widened by the AI allowlist' }),
  'POST /v1/ai/services/:id/logs/analyze': R('operator', {
    body: () => ({}),
    note: 'operator by default; widened by the AI allowlist. Unconfigured in the matrix, so the at-floor call is 400; covered by test/aiLogAnalysis.test.ts',
  }),
  'PUT /v1/ai/config': OP,
  'POST /v1/templates/:id/prepare': R('member', { body: (r) => ({ name: uniq(r, 'tpl'), projectId: r.project }) }),
  'POST /v1/templates/:id/deploy': R('member', { body: (r) => ({ name: uniq(r, 'tpl'), projectId: r.project }) }),

  // ── databases & backups ──
  'POST /v1/databases': R('member', { body: (r) => ({ name: uniq(r, 'db'), engine: 'postgres', projectId: r.project }) }),
  'POST /v1/databases/empty': R('operator', { body: (r) => ({ name: uniq(r, 'empty-db'), engine: 'postgres' }) }),
  'GET /v1/databases/:id': R('viewer'),
  'DELETE /v1/databases/:id': R('admin'),
  'GET /v1/databases/:id/logs': R('viewer'),
  'GET /v1/databases/:id/storage': R('viewer'),
  'PATCH /v1/databases/:id/limits': R('member', { body: () => ({ memLimitMb: 256 }) }),
  'POST /v1/databases/:id/start': R('member'),
  'POST /v1/databases/:id/stop': R('member'),
  'POST /v1/databases/:id/restart': R('member'),
  'GET /v1/databases/:id/credentials': R('admin'),
  'GET /v1/databases/:id/backups': R('viewer'),
  'POST /v1/databases/:id/backups': R('admin'),
  'POST /v1/databases/:id/backups/:bid/restore': R('admin'),
  'POST /v1/databases/:id/backups/drill': R('member', {
    body: (r) => ({ backupId: r.backup }),
    note: 'member may run the structural drill; the R3 `restore` probe (a yes/no oracle over the backup contents) needs admin, like download — covered by test/modules/backups.test.ts',
  }),
  'GET /v1/databases/:id/drills': R('viewer'),
  'GET /v1/databases/:id/drills/:drillId': R('viewer', { allow404: 'no drill is seeded; the lookup is covered by test/modules/backups.test.ts' }),
  // 0.12 per-database backup policy: read follows the backups list, write the backup routes.
  'GET /v1/databases/:id/backup-policy': R('viewer'),
  'PUT /v1/databases/:id/backup-policy': R('admin', { body: () => ({ enabled: true, cron: '0 3 * * *', retainCount: 7 }) }),
  'GET /v1/databases/:id/backup-replicas': R('viewer'),
  'PUT /v1/databases/:id/backup-replicas': R('operator', { body: () => ({ replicas: [] }) }),
  // R3 point-in-time recovery: reads follow the backups list, writes are database admin (like a download).
  'GET /v1/databases/:id/pitr': R('viewer'),
  'GET /v1/databases/:id/pitr/remote': OP,
  'PUT /v1/databases/:id/pitr/remote': R('operator', { body: () => ({ enabled: false, destinationId: 1, intervalMinutes: 60 }) }),
  'POST /v1/databases/:id/pitr/remote/checkpoint': R('operator', { note: 'PITR is off on the matrix database; admission refuses before external I/O.' }),
  'PUT /v1/databases/:id/pitr': R('admin', { body: () => ({ enabled: false, retentionDays: 7 }), note: 'PITR is off on the matrix database, so the at-floor call is a no-op; enabling is covered by test/modules/pitr.test.ts' }),
  'POST /v1/databases/:id/pitr/base-backup': R('admin', { note: 'PITR is off on the matrix database, so the at-floor call is a 422; covered by test/modules/pitr.test.ts' }),
  'POST /v1/databases/:id/pitr/recover': R('admin', { body: (r) => ({ name: uniq(r, 'pitr') }), note: 'PITR is off on the matrix database, so the at-floor call is a 422; covered by test/modules/pitr.test.ts' }),
  'GET /v1/databases/:id/pitr/recoveries': R('viewer'),
  'GET /v1/databases/:id/pitr/recoveries/:recoveryId': R('viewer', { allow404: 'no recovery is seeded; the lookup is covered by test/modules/pitr.test.ts' }),
  'GET /v1/databases/:id/pgbouncer': R('member'),
  'POST /v1/databases/:id/pgbouncer/enable': OP,
  'POST /v1/databases/:id/pgbouncer/disable': OP,
  'POST /v1/databases/:id/studio': OP,
  'DELETE /v1/databases/:id/studio': OP,
  'DELETE /v1/backups/:bid': R('admin'),
  'GET /v1/backups/:bid/download': R('admin'),
  'GET /v1/volumes/:name/backups': R('viewer'),

  // ── instance operator ──
  'GET /v1/activity': OP,
  'POST /v1/alerts': OP,
  'PATCH /v1/alerts/:id': OP,
  'DELETE /v1/alerts/:id': OP,
  'GET /v1/auth/oidc/providers': OP,
  'POST /v1/auth/oidc/providers': OP,
  'PATCH /v1/auth/oidc/providers/:id': OP,
  'DELETE /v1/auth/oidc/providers/:id': OP,
  'GET /v1/backup-destinations': OP,
  'POST /v1/backup-destinations': OP,
  'PATCH /v1/backup-destinations/:id': OP,
  'DELETE /v1/backup-destinations/:id': OP,
  'POST /v1/backup-destinations/:id/test': OP,
  'PATCH /v1/branding': OP,
  'POST /v1/build-cache/store': OP,
  'GET /v1/config': OP,
  'GET /v1/config/:key': OP,
  'POST /v1/config/:key': OP,
  'DELETE /v1/config/:key': OP,
  'GET /v1/config-presets': OP,
  'POST /v1/config-presets': OP,
  'GET /v1/config-presets/:id': OP,
  'DELETE /v1/config-presets/:id': OP,
  'PUT /v1/config-presets/:id/apply': OP,
  'GET /v1/containers/:container/inspect': OP,
  'GET /v1/servers/:serverId/containers/:container/inspect': OP,
  'GET /v1/servers/:serverId/volumes/:name/files': OP,
  'GET /v1/servers/:serverId/volumes/:name/files/content': OP,
  'PUT /v1/servers/:serverId/volumes/:name/files': OP,
  'POST /v1/servers/:serverId/volumes/:name/files/dir': OP,
  'DELETE /v1/servers/:serverId/volumes/:name/files': OP,
  'GET /v1/servers/:serverId/containers/:container/compose': OP,
  'GET /v1/servers/:serverId/containers/:container/files': OP,
  'GET /v1/servers/:serverId/containers/:container/files/content': OP,
  'PUT /v1/servers/:serverId/containers/:container/files': OP,
  'POST /v1/servers/:serverId/containers/:container/files/dir': OP,
  'DELETE /v1/servers/:serverId/containers/:container/files': OP,
  'GET /v1/containers/:container/compose': OP,
  'GET /v1/containers/:container/files': OP,
  'GET /v1/containers/:container/files/content': OP,
  'PUT /v1/containers/:container/files': OP,
  'POST /v1/containers/:container/files/dir': OP,
  'DELETE /v1/containers/:container/files': OP,
  'POST /v1/demo/seed': R('operator', { noPositive: 'seeds demo rows into the database every case shares' }),
  'GET /v1/doctor': OP,
  'POST /v1/doctor/fix': OP,
  'POST /v1/domain-presets/apply': OP,
  'GET /v1/egress': OP,
  'POST /v1/egress': OP,
  'DELETE /v1/egress/:projectId': OP,
  'GET /v1/firewall': OP,
  'POST /v1/firewall/recommended': OP,
  'POST /v1/firewall/rules': OP,
  'DELETE /v1/firewall/rules/:id': OP,
  'POST /v1/firewall/toggle': OP,
  'GET /v1/housekeeping/images': OP,
  'POST /v1/housekeeping/images/prune': OP,
  'POST /v1/housekeeping/prune': OP,
  'GET /v1/housekeeping/prune/config': OP,
  'PATCH /v1/housekeeping/prune/config': OP,
  'GET /v1/stats/observability': OP,
  'PATCH /v1/stats/observability': OP,
  'POST /v1/stats/observability/test': OP,
  'GET /v1/stats/prometheus': OP,
  'GET /v1/log-drains/:id/queue': OP,
  'POST /v1/log-drains/:id/queue/retry': OP,
  'DELETE /v1/log-drains/:id/queue': OP,
  'GET /v1/log-drains': OP,
  'POST /v1/log-drains': OP,
  'GET /v1/log-drains/:id': OP,
  'PATCH /v1/log-drains/:id': OP,
  'DELETE /v1/log-drains/:id': OP,
  'POST /v1/log-drains/:id/test': OP,
  'POST /v1/metric-history/flush': OP,
  'GET /v1/networks': OP,
  'POST /v1/networks': OP,
  'DELETE /v1/networks/:name': OP,
  'GET /v1/networks/:name/members': OP,
  'POST /v1/networks/attach': OP,
  'POST /v1/networks/detach': OP,
  'GET /v1/notifications/channels': OP,
  'POST /v1/notifications/channels': OP,
  'PATCH /v1/notifications/channels/:id': OP,
  'DELETE /v1/notifications/channels/:id': OP,
  'POST /v1/notifications/channels/:id/test': OP,
  'GET /v1/notifications/log': OP,
  'GET /v1/orchestrators': OP,
  'GET /v1/orchestrators/:name/stacks': OP,
  'GET /v1/orchestrators/:name/stacks/:stack': OP,
  'POST /v1/plugins/install': OP,
  'POST /v1/plugins/marketplace/refresh': OP,
  'POST /v1/plugins/:id/enable': OP,
  'POST /v1/plugins/:id/disable': R('operator', { noPositive: 'disabling a built-in plugin changes the kernel every case shares' }),
  'POST /v1/plugins/:id/reload': OP,
  'POST /v1/plugins/:id/uninstall': OP,
  'GET /v1/scim/tokens': R('operator', { note: 'SCIM tokens carry a workspace, but managing them is operator-only' }),
  'POST /v1/scim/tokens': R('operator', { note: 'SCIM tokens carry a workspace, but managing them is operator-only' }),
  'DELETE /v1/scim/tokens/:id': R('operator', { note: 'SCIM tokens carry a workspace, but managing them is operator-only' }),
  // N16: metadata of every credential on the instance, so operator-only; withdrawing one is too.
  'GET /v1/credentials': OP,
  'DELETE /v1/credentials/:kind/:id': R('operator', { allow404: 'no credential 999999 is seeded; the writes are covered by test/credentials.test.ts' }),
  'GET /v1/servers': OP,
  'POST /v1/servers': OP,
  'DELETE /v1/servers/:id': OP,
  'POST /v1/servers/:id/approve': OP,
  'POST /v1/servers/:id/reject': OP,
  'POST /v1/servers/:id/test': OP,
  'GET /v1/servers/:id/stats': OP,
  'GET /v1/servers/:id/bootstrap-logs': OP,
  'POST /v1/servers/ssh-bootstrap': OP,
  'POST /v1/servers/ssh-test': OP,
  'GET /v1/settings': OP,
  'PUT /v1/settings/acme-email': OP,
  'GET /v1/settings/panel-access': OP,
  'PUT /v1/settings/panel-access': OP,
  'PUT /v1/settings/allow-registration': OP,
  'PUT /v1/settings/dns': OP,
  'GET /v1/settings/auto-url': OP,
  'PUT /v1/settings/auto-url': R('operator', { body: () => ({ mode: 'off' }) }),
  'POST /v1/settings/auto-url/detect-ip': R('operator', {
    noPositive: 'asks a public echo service on the network; test/autoUrl.test.ts covers the route with the call stubbed',
  }),
  'GET /v1/settings/dns-records': OP,
  'PUT /v1/settings/dns-records': OP,
  'GET /v1/settings/dns-records/namecheap': OP,
  'PUT /v1/settings/dns-records/namecheap': OP,
  'POST /v1/settings/dns-records/test': OP,
  // G3.5: Route 53 / OVH / Porkbun / Hetzner credentials. The at-floor test
  // finds no active provider and makes no outbound call.
  'GET /v1/settings/dns-records/provider': OP,
  'PUT /v1/settings/dns-records/provider': OP,
  'DELETE /v1/settings/dns-records/provider': OP,
  'POST /v1/settings/dns-records/provider/test': OP,
  'GET /v1/settings/domain-policy': OP,
  'PUT /v1/settings/domain-policy': OP,
  'GET /v1/settings/enrolment': OP,
  'POST /v1/settings/enrolment/rotate': OP,
  'DELETE /v1/settings/enrolment': OP,
  'GET /v1/settings/master-key': OP,
  'POST /v1/settings/master-key/rotate': R('operator', { noPositive: 'rotating the master key re-encrypts the database every case shares' }),
  'PUT /v1/settings/panel-domain': OP,
  'PUT /v1/settings/templates-source': OP,
  'GET /v1/settings/vault': OP,
  'PUT /v1/settings/vault': OP,
  'PUT /v1/settings/vault/allowlist': OP,
  'POST /v1/settings/vault/test': OP,
  'GET /v1/sources': OP,
  'POST /v1/sources': OP,
  'PATCH /v1/sources/:id': OP,
  'DELETE /v1/sources/:id': OP,
  'GET /v1/sources/:id/branches': OP,
  'GET /v1/sources/:id/repos': OP,
  'GET /v1/sources/:id/test': OP,
  'POST /v1/sources/:id/generate-deploy-key': OP,
  // 0.13 GitHub Apps (T3): instance-level credentials, operator-only like /v1/sources.
  'POST /v1/github-apps/manifest': OP,
  'POST /v1/github-apps/manifest/complete': OP,
  'POST /v1/github-apps': OP,
  'GET /v1/github-apps': OP,
  'GET /v1/github-apps/:id': OP,
  'PATCH /v1/github-apps/:id': OP,
  'PUT /v1/github-apps/:id/private-key': OP,
  'POST /v1/github-apps/:id/webhook/sync': OP,
  'POST /v1/github-apps/:id/webhook-secret/rotate': OP,
  'DELETE /v1/github-apps/:id': OP,
  'POST /v1/github-apps/:id/installations/sync': OP,
  'GET /v1/github-apps/:id/installations': OP,
  'GET /v1/cloud/hetzner': OP,
  'PUT /v1/cloud/hetzner/token': OP,
  'DELETE /v1/cloud/hetzner/token': OP,
  'GET /v1/cloud/hetzner/options': OP,
  'GET /v1/cloud/hetzner/servers': OP,
  'POST /v1/cloud/hetzner/servers': OP,
  'DELETE /v1/cloud/hetzner/servers/:serverId': OP,
  'GET /v1/cloud/digitalocean': OP,
  'PUT /v1/cloud/digitalocean/token': OP,
  'DELETE /v1/cloud/digitalocean/token': OP,
  'GET /v1/cloud/digitalocean/options': OP,
  'GET /v1/cloud/digitalocean/servers': OP,
  'POST /v1/cloud/digitalocean/servers': OP,
  'DELETE /v1/cloud/digitalocean/servers/:serverId': OP,
  'GET /v1/cloud/vultr': OP,
  'PUT /v1/cloud/vultr/token': OP,
  'DELETE /v1/cloud/vultr/token': OP,
  'GET /v1/cloud/vultr/options': OP,
  'GET /v1/cloud/vultr/servers': OP,
  'POST /v1/cloud/vultr/servers': OP,
  'DELETE /v1/cloud/vultr/servers/:serverId': OP,
  'GET /v1/usage': OP,
  'GET /v1/usage/costs': OP,
  'PUT /v1/usage/costs': OP,
  'GET /v1/deploy-freezes': OP,
  'POST /v1/deploy-freezes': OP,
  'DELETE /v1/deploy-freezes/:id': OP,
  'GET /v1/image-scanning': OP,
  'PUT /v1/image-scanning': R('operator', { body: () => ({ rescanHours: 24 }) }),
  // R4 remote MCP: the policy is the operator's; the endpoint checks the caller's own
  // credential (outside `authenticate`) and answers 404 while the policy is off.
  'GET /v1/mcp/policy': OP,
  'PUT /v1/mcp/policy': R('operator', { body: () => ({ readOnly: false }) }),
  'POST /v1/mcp': R('authed', { note: 'off by default (404 to any caller); test/modules/mcpHttp.test.ts drives it on with real tokens' }),
  'GET /.well-known/oauth-protected-resource': R('public', { note: 'R4 discovery; 404 while remote MCP is off' }),
  'GET /.well-known/oauth-protected-resource/v1/mcp': R('public', { note: 'R4 discovery; 404 while remote MCP is off' }),
  'GET /.well-known/oauth-authorization-server': R('public', { note: 'R4 discovery; 404 while remote MCP is off' }),
  'POST /v1/oauth/register': R('public', { note: 'R4 dynamic client registration is anonymous by design (RFC 7591); capped and swept' }),
  'POST /v1/oauth/token': R('public', { note: 'R4 token endpoint: the code, PKCE verifier or refresh token is the credential' }),
  'POST /v1/oauth/revoke': R('public', { note: 'R4 RFC 7009: holding a token is enough to end it' }),
  'GET /v1/oauth/authorize': R('authed', { note: 'R4 consent page check; interactive sessions only (test/modules/mcpOAuth.test.ts)' }),
  'POST /v1/oauth/authorize': R('authed', { note: 'R4 consent decision; interactive sessions only (test/modules/mcpOAuth.test.ts)' }),
  'GET /v1/mcp': R('public', { note: 'stateless endpoint: 405 with Allow: POST, before any credential check' }),
  'DELETE /v1/mcp': R('public', { note: 'stateless endpoint: 405 with Allow: POST, before any credential check' }),
  'GET /v1/os-updates': OP,
  'POST /v1/os-updates/auto': OP,
  'GET /v1/servers/:serverId/os-updates': OP,
  'POST /v1/servers/:serverId/os-updates/auto': OP,
  'GET /v1/github-apps/:id/runners': OP,
  'PUT /v1/github-apps/:id/runners': OP,
  'DELETE /v1/github-apps/:id/runners/:name': OP,
  'GET /v1/sso/providers': OP,
  'POST /v1/sso/providers': OP,
  'DELETE /v1/sso/providers/:id': OP,
  'GET /v1/system/resources': OP,
  'GET /v1/system/docker-events': OP,
  'GET /v1/system/export': OP,
  'GET /v1/gitops': OP,
  'PUT /v1/gitops': R('operator', { body: () => ({ enabled: false, repoUrl: 'https://github.com/acme/instance' }) }),
  'DELETE /v1/gitops': OP,
  'POST /v1/gitops/check': OP,
  'POST /v1/gitops/apply': OP,
  'POST /v1/gitops/plan': OP,
  'GET /v1/gitops/export': OP,
  'POST /v1/system/import': OP,
  'POST /v1/system/prune-images': OP,
  'GET /v1/system/update-check': OP,
  'GET /v1/system/update-channel': OP,
  'PUT /v1/system/update-channel': OP,
  'POST /v1/system/update-start': OP,
  'GET /v1/system/update-status': OP,
  'GET /v1/system/panel-backup': OP,
  'PUT /v1/system/panel-backup': OP,
  'POST /v1/system/panel-backup/run': OP,
  'GET /v1/system/panel-backup/remote': OP,
  'POST /v1/system/panel-backup/restore': OP,
  'DELETE /v1/templates/community/:id': OP,
  'POST /v1/templates/community/import': OP,
  'POST /v1/traefik/backup-certs': OP,
  'GET /v1/traefik/certificates': OP,
  'GET /v1/traefik/certificates/expiring': OP,
  'GET /v1/traefik/certificates/inventory': OP,
  'GET /v1/traefik/config': OP,
  'GET /v1/traefik/logs': OP,
  'GET /v1/traefik/http3': OP,
  'PUT /v1/traefik/http3': OP,
  'GET /v1/host-ips': OP,
  // 0.16.8 uptime monitors and status pages: operators manage, members read the monitors of their services.
  'GET /v1/monitors': R('authed'),
  'GET /v1/monitors/:id': R('authed', { allow404: 'no monitor is seeded; visibility is covered by test/uptimeRoutes.test.ts' }),
  'GET /v1/monitors/:id/checks': R('authed', { allow404: 'no monitor is seeded; visibility is covered by test/uptimeRoutes.test.ts' }),
  'POST /v1/monitors': OP,
  'PATCH /v1/monitors/:id': OP,
  'DELETE /v1/monitors/:id': OP,
  'POST /v1/monitors/:id/check': OP,
  'GET /v1/status-pages': OP,
  'GET /v1/status-pages/:id': OP,
  'POST /v1/status-pages': OP,
  'PATCH /v1/status-pages/:id': OP,
  'DELETE /v1/status-pages/:id': OP,
  'GET /v1/status/:slug': R('public', { allow404: 'no status page is published in the shared seed; covered by test/uptimeRoutes.test.ts' }),
  'GET /status/:slug': R('public', { allow404: 'no status page is published in the shared seed; covered by test/uptimeRoutes.test.ts' }),
  'GET /v1/host-ips/primary': R('authed'),
  'PUT /v1/host-ips/:ip': OP,
  'DELETE /v1/host-ips/:ip': OP,
  'POST /v1/traefik/restart': OP,
  'GET /v1/traefik/status': OP,
  'POST /v1/traefik/update': OP,
  'GET /v1/traefik/version': OP,
  'GET /v1/tunnels': OP,
  'POST /v1/tunnels': OP,
  'DELETE /v1/tunnels/:id': OP,
  'GET /v1/users': OP,
  'POST /v1/users': OP,
  'DELETE /v1/users/:id': OP,
  'PATCH /v1/users/:id/operator': OP,
  'PATCH /v1/users/:id/password': OP,
  'POST /v1/users/:id/2fa/reset': OP,
  'POST /v1/users/:id/reset-link': OP,
  'GET /v1/volumes': OP,
  'POST /v1/volumes/prune': OP,
  'DELETE /v1/volumes/:name': OP,
  'POST /v1/volumes/:name/backups': OP,
  'POST /v1/volumes/:name/backups/:bid/restore': OP,
  'GET /v1/volumes/:name/backups/:bid/download': OP,
  'GET /v1/volumes/:name/files': OP,
  'GET /v1/volumes/:name/files/content': OP,
  'PUT /v1/volumes/:name/files': OP,
  'POST /v1/volumes/:name/files/dir': OP,
  'DELETE /v1/volumes/:name/files': OP,
  // ── 0.14 T2 proxy management ──
  // Operator only: a custom router or a wildcard certificate would let a member take over other tenants' hostnames.
  'GET /v1/traefik/custom-config': OP,
  'POST /v1/traefik/custom-config/validate': OP,
  'PUT /v1/traefik/custom-config': OP,
  'DELETE /v1/traefik/custom-config': OP,
  'GET /v1/traefik/certificates/custom': OP,
  'GET /v1/traefik/certificates/shared': OP,
  'PUT /v1/traefik/certificates/shared': R('operator', { body: () => ({ enabled: false }) }),
  'POST /v1/traefik/certificates/custom': OP,
  'PUT /v1/traefik/certificates/custom/:id': OP,
  'DELETE /v1/traefik/certificates/custom/:id': OP,
  // ── end 0.14 T2 ──
  // ── 0.14 T3 public access ──
  // Reading needs admin on the database (it names the port and the
  // allow-list). Changing it is operator-only: it spends a host port and puts
  // root credentials within reach of the internet. The at-floor PUT sends
  // `{}` (a 400 before anything runs); DELETE without a row is a no-op.
  'GET /v1/databases/:id/public-access': R('admin'),
  'PUT /v1/databases/:id/public-access': OP,
  'DELETE /v1/databases/:id/public-access': OP,
  // ── end 0.14 T3 ──
  // ── 0.14 T4 database import ──
  'GET /v1/databases/:id/imports': R('admin'),
  'POST /v1/databases/:id/imports': R('operator', {
    body: () => ({ source: 's3', destinationId: 999999, key: 'ninedeploy/app.dump' }),
    note: 'an UPLOAD body needs only admin on the database (covered by test/modules/databaseImports.test.ts); this entry pins the S3 body, which is operator-only — an owner or admin sending it gets 403',
  }),
  'GET /v1/databases/:id/imports/:importId': R('admin', { allow404: 'no import row is seeded' }),
  'DELETE /v1/databases/:id/imports/:importId': R('admin', { allow404: 'no import row is seeded' }),
  'PUT /v1/databases/:id/imports/:importId/chunks/:index': R('admin', {
    allow404: 'no import row is seeded; chunk order, size and the creator check are covered by test/modules/databaseImports.test.ts',
  }),
  'POST /v1/databases/:id/imports/:importId/start': R('admin', {
    allow404: 'no import row is seeded; the creator check and refusals are covered by test/modules/databaseImports.test.ts',
  }),
  'GET /v1/backup-destinations/:id/objects': OP,
  // ── end 0.14 T4 ──
  // ── O2 database major upgrade: reading is a viewer's; starting, rolling back
  // and finalizing stop the database, so they take its admin role (like delete).
  'GET /v1/databases/:id/upgrades': R('viewer'),
  'GET /v1/databases/:id/upgrades/options': R('viewer'),
  'POST /v1/databases/:id/upgrades': R('admin', {
    body: () => ({ toMajor: 18 }),
    note: 'the seeded database has no running container, so an admin gets the 409 refusal; the run is covered by test/lib/databaseUpgrade.test.ts',
  }),
  'POST /v1/databases/:id/upgrades/:upgradeId/rollback': R('admin', { allow404: 'no upgrade row is seeded' }),
  'POST /v1/databases/:id/upgrades/:upgradeId/finalize': R('admin', { allow404: 'no upgrade row is seeded' }),
  // ── N12 the release of a database without a version: reading is a viewer's; naming it writes the row, so it takes its admin role.
  'GET /v1/databases/:id/version': R('viewer'),
  'PUT /v1/databases/:id/version': R('admin', {
    body: () => ({ version: '18' }),
    note: 'the seeded database has a version, so an admin gets the 409 refusal; the cases are covered by test/lib/databaseVersion.test.ts',
  }),
  // ── N12 a standby of a PostgreSQL database: reading is a viewer's; making, arming, removing, promoting and finalizing take its admin role.
  'GET /v1/databases/:id/standby': R('viewer'),
  'POST /v1/databases/:id/standby': R('admin', {
    body: () => ({}),
    note: 'the seeded database is not one a standby is offered for, so an admin gets the refusal; the build is covered by test/lib/databaseStandby.test.ts',
  }),
  'PUT /v1/databases/:id/standby': R('admin', {
    body: () => ({ autoFailover: true }),
    note: 'the seeded database has no standby, so an admin gets the 409; arming is covered by test/lib/databaseStandby.test.ts and test/modules/databaseStandbys.test.ts',
  }),
  'DELETE /v1/databases/:id/standby': R('admin', {
    note: 'the seeded database has no standby, so an admin gets the 409; the cases are covered by test/lib/databaseStandby.test.ts',
  }),
  'POST /v1/databases/:id/standby/promote': R('admin', {
    body: () => ({}),
    note: 'the seeded database has no standby, so an admin gets the 409; the promotion is covered by test/lib/databaseStandby.test.ts',
  }),
  'POST /v1/databases/:id/standby/rewind': R('admin', {
    note: 'the seeded database has no promoted standby, so an admin gets the 409; the rewind is covered by test/lib/databaseStandby.test.ts',
  }),
  'POST /v1/databases/:id/standby/finalize': R('admin', {
    note: 'the seeded database has no promoted standby, so an admin gets the 409; the cases are covered by test/lib/databaseStandby.test.ts',
  }),
  // ── end O2 ──
  // ── A1 service volume import (operator: a volume restore's floor) ──
  'GET /v1/services/:id/volume-imports': OP,
  'POST /v1/services/:id/volume-imports': R('operator', {
    body: () => ({ sizeBytes: 10, sha256: 'a'.repeat(64) }),
    noPositive: 'an accepted create writes a staging file under the backups directory; the operator-only floor, refusals, chunks and start are covered by test/modules/volumeImports.test.ts',
  }),
  'GET /v1/services/:id/volume-imports/:importId': R('operator', { allow404: 'no import row is seeded' }),
  'DELETE /v1/services/:id/volume-imports/:importId': R('operator', { allow404: 'no import row is seeded' }),
  'PUT /v1/services/:id/volume-imports/:importId/chunks/:index': R('operator', {
    allow404: 'no import row is seeded; chunk order, size and the creator check are covered by test/modules/volumeImports.test.ts',
  }),
  'POST /v1/services/:id/volume-imports/:importId/start': R('operator', {
    allow404: 'no import row is seeded; the creator check and refusals are covered by test/modules/volumeImports.test.ts',
  }),
  // ── 0.14 T5 secret providers ──
  // Operator only (own authenticate + requireAdmin hooks). The at-floor PUT
  // sends `{}` (a 400, nothing saved), so the test route then finds no
  // provider and makes no outbound call.
  'GET /v1/settings/secret-providers': OP,
  'PUT /v1/settings/secret-providers/vault': OP,
  'PUT /v1/settings/secret-providers/aws': OP,
  'DELETE /v1/settings/secret-providers/vault': OP,
  'DELETE /v1/settings/secret-providers/aws': OP,
  'POST /v1/settings/secret-providers/vault/test': OP,
  'POST /v1/settings/secret-providers/aws/test': OP,
  // G3.2: GCP, Azure, 1Password Connect and exec — same three routes each.
  ...Object.fromEntries(
    ['gcp', 'azure', 'onepassword', 'exec'].flatMap((k) => [
      [`PUT /v1/settings/secret-providers/${k}`, OP],
      [`DELETE /v1/settings/secret-providers/${k}`, OP],
      [`POST /v1/settings/secret-providers/${k}/test`, OP],
    ]),
  ),
  // ── end 0.14 T5 ──
  // 0.15 (DESIGN §1.8, §2.7, §3.1, §4.7): each task uncomments or adds its
  // entries in the same change that registers the route — a stale entry (no
  // such route) fails `classifies every registered route`.
  // ── 0.15 T2a terminals ──
  // Operator only, no PREFIX_SCOPES entry (fine-grained tokens refused).
  'POST /v1/terminals': R('operator', { noPositive: 'opens a shell' }),
  'GET /v1/terminals': OP,
  'GET /v1/terminals/:id': OP,
  'DELETE /v1/terminals/:id': OP,
  'GET /v1/terminals/settings': OP,
  'PUT /v1/terminals/settings': OP,
  'GET /v1/terminals/:id/attach': R('operator', { skip: 'WebSocket — covered by test/terminalsWs.test.ts' }),
  // ── end 0.15 T2a ──
  // ── 0.15 T2b node terminals ──
  // ── end 0.15 T2b ──
  // ── 0.15 T3 traffic ──
  // Instance-wide analytics: operator only. The PUT's positive call sends {}
  // (no toggle), so it never reaches Traefik.
  'GET /v1/traffic/settings': OP,
  'PUT /v1/traffic/settings': OP,
  'GET /v1/traffic/summary': OP,
  // Any seat on the service (loadServiceForUser); empty series without data.
  'GET /v1/services/:id/traffic': R('viewer'),
  // ── end 0.15 T3 ──
  // ── 0.15 T4 openapi ──
  // Behind login (owner decision O4); no PREFIX_SCOPES entry, so fine-grained tokens are refused.
  'GET /v1/openapi.json': R('authed'),
  // ── end 0.15 T4 ──
  // ── 0.15 T5 access grants ──
  // Workspace admin floor (operators pass); no PREFIX_SCOPES entry, so
  // fine-grained tokens are refused. `victim` holds a seat in A, so A's admin
  // may name them.
  'GET /v1/workspaces/:wid/access-grants': R('admin'),
  'POST /v1/workspaces/:wid/access-grants': R('admin', { body: (r) => ({ userId: r.victim, projectId: r.project, role: 'viewer' }) }),
  'PATCH /v1/workspaces/:wid/access-grants/:grantId': R('admin', { body: () => ({ role: 'viewer' }) }),
  'DELETE /v1/workspaces/:wid/access-grants/:grantId': R('admin'),
  // Project admin: a workspace admin seat, or an admin project grant.
  'GET /v1/projects/:id/access': R('admin'),
  'GET /v1/access/me': R('self'),
  // ── end 0.15 T5 ──
  // 0.16 multi-node (design §9 M3): each task adds its entries in its block in
  // the same change that registers the route — a stale entry (no such route)
  // fails `classifies every registered route`. Node placement, server roles
  // and Swarm are operator; transfer history and Swarm status of one service
  // are `viewer` (design §6.4, §7.5).
  // ── 0.16 T2 agent transport ──
  // ── end 0.16 T2 ──
  // ── 0.16 T3 node builds and private clones ──
  // ── end 0.16 T3 ──
  // ── 0.16 T4 build placement ──
  // Reading a service's placement and its transfer history needs any seat on
  // the service. Setting the placement is operator-only (an instance resource
  // decision, like serverId; a push registry is an operator credential): the
  // at-floor PUT sends {} (nothing changes). PATCH /v1/servers/:id is
  // operator-only like every /v1/servers route; no server row is seeded.
  'GET /v1/services/:id/placement': R('viewer'),
  'PUT /v1/services/:id/placement': R('operator', { body: () => ({}) }),
  'GET /v1/services/:id/image-transfers': R('viewer'),
  'GET /v1/deployments/:id/image-transfers': R('viewer'),
  'PATCH /v1/servers/:id': R('operator', { body: () => ({ buildConcurrency: 2 }), allow404: 'no server row is seeded' }),
  // ── end 0.16 T4 ──
  // ── 0.16 T5 node volumes ──
  // An instance resource, like every /v1/volumes mutation: operator only. The
  // positive call creates on the panel host, whose docker is disabled here.
  'POST /v1/volumes': R('operator', { body: (r) => ({ name: `nd-svc-${uniq(r, 'vol')}` }) }),
  // ── end 0.16 T5 ──
  // ── 0.16 T6 node databases ──
  // ── end 0.16 T6 ──
  // ── 0.16 T7 swarm ──
  // Swarm is an instance resource on the panel host's daemon: operator only.
  // `init` mutates the host daemon (and needs an interactive session with
  // step-up), so its at-floor call is not made here. The settings call
  // disables (no step-up); join/leave have no server row seeded. A service's
  // Swarm tasks are readable with any seat on the service.
  'GET /v1/swarm': OP,
  'POST /v1/swarm/init': R('operator', {
    body: () => ({ advertiseAddr: '10.0.0.1' }),
    noPositive: 'runs `docker swarm init` on the panel host from an interactive session with step-up; covered by test/swarmRoutes.test.ts',
  }),
  'PUT /v1/swarm/settings': R('operator', { body: () => ({ enabled: false }) }),
  'POST /v1/servers/:id/swarm/join': R('operator', { allow404: 'no server row is seeded' }),
  'POST /v1/servers/:id/swarm/leave': R('operator', { allow404: 'no server row is seeded' }),
  'GET /v1/services/:id/swarm': R('viewer'),
  // ── end 0.16 T7 ──
};

// ── harness ──────────────────────────────────────────────────────────────
interface Reply {
  status: number;
  body: string;
}

async function call(who: Who, method: string, url: string, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (who !== 'anon') {
    // Minted per call from the live row: a logout or password route bumps
    // tokenVersion, which must not lock the identity out of later routes.
    const row = await db.query.users.findFirst({ where: (t, { eq }) => eq(t.id, ids[who]) });
    headers['authorization'] = `Bearer ${await signAccessToken(ids[who], row?.tokenVersion ?? 0)}`;
  }
  const res = await app.inject({
    method: method as 'GET',
    url,
    headers,
    ...(body !== undefined && method !== 'GET' && method !== 'DELETE' ? { payload: body as object } : {}),
  });
  return { status: res.statusCode, body: res.body };
}

const errorText = (r: Reply) => {
  try {
    return (JSON.parse(r.body) as { error?: { message?: string } }).error?.message ?? r.body.slice(0, 120);
  } catch {
    return r.body.slice(0, 120);
  }
};

/**
 * Write journal: an AFTER INSERT/UPDATE/DELETE trigger on every table except
 * the append-only audit trail records the table name, whichever connection
 * wrote it. `mark()` → call → `writesSince(mark)` names every table a request
 * touched — including a write it later undid by hand.
 */
interface Mark {
  row: number;
  effect: number;
}
async function mark(): Promise<Mark> {
  const [row] = (await db.all(S.sql.raw('SELECT coalesce(max(rowid), 0) AS m FROM authz_writes'))) as Array<{ m: number }>;
  return { row: row!.m, effect: hoisted.effects.length };
}
/** Tables written and outside effects attempted since `m`. */
async function writesSince(m: Mark, ignore: string[] = []): Promise<string[]> {
  const rows = (await db.all(S.sql.raw(`SELECT DISTINCT tbl FROM authz_writes WHERE rowid > ${m.row}`))) as Array<{ tbl: string }>;
  const effects = [...new Set(hoisted.effects.slice(m.effect))].map((e) => `[${e}]`);
  return [...rows.map((r) => r.tbl).filter((t) => !ignore.includes(t)), ...effects];
}

interface RouteEntry {
  key: string;
  method: string;
  url: string;
}
function liveRoutes(): RouteEntry[] {
  const out = new Map<string, RouteEntry>();
  for (const r of hoisted.routes) {
    const methods = [r.method].flat();
    // A catch-all proxy registers every verb; one classification covers it.
    if (methods.length > 3) {
      out.set(`ALL ${r.url}`, { key: `ALL ${r.url}`, method: 'GET', url: r.url });
      continue;
    }
    for (const m of methods) {
      // HEAD mirrors GET; `OPTIONS *` is the CORS preflight.
      if (m === 'HEAD' || (m === 'OPTIONS' && r.url === '*')) continue;
      out.set(`${m} ${r.url}`, { key: `${m} ${r.url}`, method: m, url: r.url });
    }
  }
  return [...out.values()].sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
}

/** True when a body/query builder names resource ids — such a body gets a mixed-ownership variant. */
function readsIds(fn: ((r: Res) => unknown) | undefined): boolean {
  if (!fn) return false;
  const seen = new Set<string>();
  const probe = new Proxy({} as Res, {
    get: (_t, k) => {
      seen.add(String(k));
      return typeof k === 'string' && /Name|Token|Slug|Email|Secret/.test(k) ? 'x' : 1;
    },
  });
  fn(probe);
  return [...seen].some((k) => k !== 'n');
}

const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };
const isRoleFloor = (f: Floor): f is Role => f in RANK;

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('DOCKER_HOST', 'tcp://127.0.0.1:9');
  vi.stubEnv('NINEDEPLOY_DATA_DIR', tmp);
  vi.stubEnv('NINEDEPLOY_DB_PATH', path.join(tmp, 'nd.db'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (u: unknown) => {
      hoisted.effects.push(`fetch ${String(u).slice(0, 60)}`);
      throw new Error('network disabled in authz matrix');
    }),
  );
  mkdirSync(path.join(tmp, 'logs'), { recursive: true });
  mkdirSync(path.join(tmp, 'backups'), { recursive: true });
  const mod = await import('../src/app.js');
  app = await mod.buildApp();
  // ~4k requests: request logging would bury the suite's output.
  app.log.level = 'silent';
  await app.ready();
  db = (app as unknown as { db: DB }).db;
  S = await import('@ninedeploy/db');
  crypto = await import('../src/lib/crypto.js');
  signAccessToken = (await import('../src/lib/jwt.js')).signAccessToken;
  const user = async (key: Named, operator = false) => {
    // The leaver's own account is not workspace A data — only what they created there is.
    const domain = key === 'leaverA' ? 'other' : key.endsWith('A') ? MARK_A : key.endsWith('B') ? MARK_B : 'other';
    const [row] = await db
      .insert(S.users)
      .values({ email: `${key.toLowerCase()}@${domain}.test`, passwordHash: 'x', name: key, isInstanceOperator: operator })
      .returning();
    ids[key] = row!.id;
  };
  await user('operator', true);
  for (const side of ['A', 'B'] as const) for (const role of ROLES) await user(`${role}${side}`);
  await user('outsider');
  await user('leaverA');
  // 0.15 T5: grant-only identities (none until T5 adds them above).
  for (const key of EXTRA_IDENTITIES) await user(key);
  const rows = (await db.all(
    S.sql.raw(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'`),
  )) as Array<{ name: string }>;
  await db.run(S.sql.raw('PRAGMA synchronous = OFF'));
  await db.run(S.sql.raw('CREATE TABLE authz_writes (tbl TEXT NOT NULL)'));
  for (const { name } of rows) {
    if (name === 'audit_log') continue;
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      await db.run(
        S.sql.raw(`CREATE TRIGGER "authz_${op}_${name}" AFTER ${op} ON "${name}" BEGIN INSERT INTO authz_writes (tbl) VALUES ('${name}'); END`),
      );
    }
  }
  B = await seed('B');
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

describe('authorization matrix (r690)', () => {
  it('classifies every registered route — a new route must be added to MATRIX with its floor', () => {
    const live = liveRoutes();
    expect(live.length).toBeGreaterThan(300);
    const missing = live.filter((r) => !(r.key in MATRIX)).map((r) => r.key);
    expect(missing, 'unclassified routes').toEqual([]);
    const stale = Object.keys(MATRIX).filter((k) => !live.some((r) => r.key === k));
    expect(stale, 'MATRIX entries for routes that no longer exist').toEqual([]);
  });

  it('keeps the skip list short and justified', () => {
    const skipped = Object.values(MATRIX).filter((r) => r.skip);
    // Three 0.14 sockets, the 0.15 terminal attach socket (block 0.15 T2a) and
    // the G5.8 database and service tunnel sockets, whose role floors their own
    // tests cover (a member seat refused, an admin seat carried).
    expect(skipped.length).toBeLessThanOrEqual(6);
    for (const r of skipped) expect(r.skip).toMatch(/covered by/);
  });

  const CASES = Object.entries(MATRIX)
    .filter(([, r]) => !r.skip)
    .map(([key, rule]) => ({ key, rule }));

  // A loop, not it.each: it.each's $key interpolation truncates long names.
  for (const { key, rule } of CASES) it(key, async () => {
    const [method, url] = key.split(' ') as [string, string];
    const verb = method === 'ALL' ? 'GET' : method;
    const params = paramCount(url);
    const problems: string[] = [];
    const A = await seed('A');
    // A list route also gets every filter a list understands, pointed at A:
    // a filter must narrow what the caller may see, never widen it.
    const query = (r: Res) =>
      rule.query
        ? rule.query(r)
        : rule.floor === 'authed' && verb === 'GET' && params === 0
          ? `workspaceId=${r.ws}&projectId=${r.project}&serviceId=${r.service}&environmentId=${r.environment}&tagProjectIds=${r.project}&tagWorkspaceIds=${r.ws}&tagLabelIds=${r.label}`
          : '';
    const urlFor = (parent: Res, child: Res = parent) => {
      const q = query(child);
      return `${fill(url, parent, child)}${q ? `?${q}` : ''}`;
    };
    const bodyFor = (r: Res) => (rule.body ? rule.body(r) : verb === 'GET' || verb === 'DELETE' ? undefined : {});
    const leak = (who: Who, res: Reply) => {
      // A token route answers whoever holds the secret — that is its design.
      if (rule.floor !== 'token' && res.status < 300 && res.body.includes(MARK_A)) {
        problems.push(`${who}: a 2xx response carries workspace A data`);
      }
    };

    // 1. no credential
    if (rule.floor !== 'public' && rule.floor !== 'token' && rule.floor !== 'scim') {
      const res = await call('anon', verb, urlFor(A), bodyFor(A));
      if (res.status !== 401) problems.push(`anon: expected 401, got ${res.status} (${errorText(res)})`);
    } else if (rule.floor === 'token' && url.includes(':token')) {
      const res = await call('anon', verb, url.replace(':token', 'zz-not-a-real-token-000000000000000000000000'), bodyFor(A));
      if (res.status < 400) problems.push(`anon with a bogus token: expected 4xx, got ${res.status}`);
    }

    if (rule.floor === 'scim') {
      if (params > 0) {
        const m = await mark();
        const res = await app.inject({
          method: verb as 'GET',
          url: urlFor(A),
          headers: { authorization: `Bearer ${B.scimSecret}` },
          ...(verb !== 'GET' && verb !== 'DELETE' ? { payload: { Operations: [{ op: 'replace', path: 'active', value: false }] } } : {}),
        });
        if (res.statusCode !== 404) problems.push(`B's SCIM token on A's user: expected 404, got ${res.statusCode}`);
        // B's own token row stamps its last use; nothing else may move.
        const changed = await writesSince(m, ['scim_tokens']);
        if (changed.length) problems.push(`B's SCIM token on A's user wrote: ${changed.join(', ')}`);
      } else if (verb === 'GET') {
        const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${B.scimSecret}` } });
        if (res.body.includes(MARK_A)) problems.push(`B's SCIM token lists workspace A users`);
      }
      const anon = await app.inject({ method: verb as 'GET', url: urlFor(A) });
      if (anon.statusCode !== 401) problems.push(`anon SCIM: expected 401, got ${anon.statusCode}`);
    }

    // 2. cross-tenant: every B identity and the outsider, A's ids everywhere
    if (rule.floor !== 'public' && rule.floor !== 'scim') {
      const targetsA = params > 0 || readsIds(rule.body) || readsIds(rule.query);
      const whos: Who[] = rule.floor === 'self' && params > 0 ? [...OTHERS, 'adminA', 'operator'] : OTHERS;
      const m = await mark();
      for (const who of whos) {
        const res = await call(who, verb, urlFor(A), bodyFor(A));
        leak(who, res);
        if (targetsA && res.status >= 500) problems.push(`${who} on A's ids: ${res.status} (${errorText(res)})`);
        else if (targetsA && rule.floor !== 'token' && rule.floor !== 'authed' && ![403, 404].includes(res.status)) {
          problems.push(`${who} on A's ids: expected 403/404, got ${res.status} (${errorText(res)})`);
        } else if (rule.floor === 'token' && verb !== 'GET' && res.status < 400) {
          // Holding A's secret is not enough to ACT on it as someone else
          // (accept an invitation or a domain transfer meant for A's user).
          problems.push(`${who} with A's secret: expected 4xx, got ${res.status} (${errorText(res)})`);
        }
      }
      if (targetsA) {
        const changed = await writesSince(m);
        if (changed.length) problems.push(`cross-tenant calls wrote: ${changed.join(', ')}`);
      }
    }

    // 3. mixed ownership: B's owner, B's own parent, A's child / A's ids in the body
    if (isRoleFloor(rule.floor) || rule.floor === 'token') {
      const variants: Array<[string, string, unknown]> = [];
      // Only when a child parameter actually names a different row in A.
      if (params > 1 && fill(url, B, A) !== fill(url, B, B)) variants.push(["B's parent + A's child", urlFor(B, A), bodyFor(B)]);
      if (readsIds(rule.body)) variants.push(["B's resource + A's ids in the body", urlFor(B), bodyFor(A)]);
      for (const [label, u, b] of variants) {
        const m = await mark();
        const res = await call('ownerB', verb, u, b);
        leak('ownerB', res);
        if (![403, 404].includes(res.status) && !(rule.mixedStatus ?? []).includes(res.status)) {
          problems.push(`ownerB, ${label}: expected 403/404, got ${res.status} (${errorText(res)})`);
        }
        const changed = await writesSince(m);
        if (changed.length) problems.push(`ownerB, ${label}: wrote ${changed.join(', ')}`);
      }
    }

    // 4. role floor inside workspace A
    if (isRoleFloor(rule.floor) || rule.floor === 'operator') {
      const floor = rule.floor;
      const below: Who[] =
        floor === 'operator'
          ? ['ownerA', 'adminA', 'memberA', 'viewerA']
          : ROLES.filter((r) => RANK[r] < RANK[floor]).map((r) => `${r}A` as Who);
      const m = await mark();
      for (const who of below) {
        const res = await call(who, verb, urlFor(A), bodyFor(A));
        if (![403, 404].includes(res.status)) {
          problems.push(`${who}, below the "${floor}" floor: expected 403/404, got ${res.status} (${errorText(res)})`);
        }
      }
      const changed = await writesSince(m);
      if (changed.length) problems.push(`below-floor calls wrote: ${changed.join(', ')}`);
    }
    const positive = !rule.noPositive && !['public', 'token', 'scim'].includes(rule.floor);
    if (positive) {
      const at: Who =
        rule.floor === 'operator' ? 'operator' : rule.floor === 'authed' ? 'outsider' : rule.floor === 'self' ? 'ownerA' : (`${rule.floor}A` as Who);
      const res = await call(at, verb, urlFor(A), bodyFor(A));
      // An operator passes every loader, so a 404 there is a missing
      // instance-level fixture (no source/tunnel/server rows), not a denial.
      const refused =
        res.status === 401 || res.status === 403 || (res.status === 404 && params > 0 && !rule.allow404 && rule.floor !== 'operator');
      if (refused) problems.push(`${at}, AT the "${rule.floor}" floor, was refused: ${res.status} (${errorText(res)})`);
    }

    // 5. secrets stay at the admin tier: a viewer or member seat never reads one
    if (verb === 'GET' && (rule.floor === 'authed' || rule.floor === 'viewer' || rule.floor === 'member')) {
      for (const who of ['viewerA', 'memberA'] as const) {
        const res = await call(who, verb, urlFor(A));
        if (res.status < 300 && res.body.includes(SECRET)) problems.push(`${who}: a 2xx response carries a secret value`);
      }
    }

    expect(problems, `${key}\n  ${problems.join('\n  ')}`).toEqual([]);
  });
});

// ── 0.15 T4 openapi ──
/**
 * On since T4: every route that predates 0.15 has its ROUTE_SPECS entry, so
 * every live route must carry one (a 0.15 route counts once it is registered).
 */
const ROUTE_SPECS_ENFORCED = true;

describe('OpenAPI documentation agrees with enforcement (0.15 T4)', () => {
  it("every ROUTE_SPECS entry's floor equals its MATRIX floor", async () => {
    const { ROUTE_SPECS } = await import('../src/openapi/specs/index.js');
    const drift = Object.entries(ROUTE_SPECS)
      .filter(([key, spec]) => MATRIX[key]?.floor !== spec.floor)
      .map(([key, spec]) => `${key}: spec says ${spec.floor}, MATRIX says ${MATRIX[key]?.floor ?? '(unclassified)'}`);
    expect(drift, 'documented floor differs from the enforced one').toEqual([]);
  });

  it('serves the spec to a signed-in caller, documenting every live route (no undocumented operation)', async () => {
    const res = await call('outsider', 'GET', '/v1/openapi.json');
    expect(res.status).toBe(200);
    const doc = JSON.parse(res.body) as { openapi: string; paths: Record<string, Record<string, Record<string, unknown>>> };
    expect(doc.openapi).toBe('3.1.0');
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p));
    expect(ops).toHaveLength(liveRoutes().length);
    expect(ops.filter((op) => op['x-ninedeploy-undocumented']).map((op) => op['operationId'])).toEqual([]);
    expect((await call('anon', 'GET', '/v1/openapi.json')).status).toBe(401);
  });
});
// ── end 0.15 T4 ──

// ── 0.15 T1 openapi coverage (DESIGN §3.2) ──
/** Routes added in 0.15: each needs its ROUTE_SPECS entry from day one. */
const NEW_015_ROUTE =
  /^[A-Z]+ \/v1\/(?:terminals(?:\/|$)|traffic(?:\/|$)|access(?:\/|$)|openapi\.json$|services\/:id\/traffic$|workspaces\/:wid\/access-grants|projects\/:id\/access$)/;

describe('OpenAPI route coverage (0.15)', () => {
  it('the route registry sees every route the app registers (its onRoute hook precedes every module)', () => {
    const registry = app.routeRegistry.list().map((r) => r.key);
    expect(registry).toEqual(liveRoutes().map((r) => r.key));
  });

  it('every ROUTE_SPECS entry names a live route', async () => {
    const { ROUTE_SPECS } = await import('../src/openapi/specs/index.js');
    const live = new Set(liveRoutes().map((r) => r.key));
    expect(Object.keys(ROUTE_SPECS).filter((k) => !live.has(k)), 'ROUTE_SPECS entries for routes that do not exist').toEqual([]);
  });

  it('every 0.15 route has a ROUTE_SPECS entry', async () => {
    const { ROUTE_SPECS } = await import('../src/openapi/specs/index.js');
    const missing = liveRoutes()
      .map((r) => r.key)
      .filter((k) => NEW_015_ROUTE.test(k) && !(k in ROUTE_SPECS));
    expect(missing, 'undocumented 0.15 routes').toEqual([]);
  });

  it.skipIf(!ROUTE_SPECS_ENFORCED)('every live route has a ROUTE_SPECS entry', async () => {
    const { ROUTE_SPECS } = await import('../src/openapi/specs/index.js');
    const missing = liveRoutes()
      .map((r) => r.key)
      .filter((k) => !(k in ROUTE_SPECS));
    expect(missing, 'routes without a ROUTE_SPECS entry').toEqual([]);
  });
});
// ── end 0.15 T1 ──

// ── 0.16 T1 openapi coverage (design §9 M3) ──
/** Routes the multi-node work adds under new paths: each needs its ROUTE_SPECS entry from day one. */
const NEW_016_ROUTE =
  /^[A-Z]+ \/v1\/(?:swarm(?:\/|$)|deployments\/|servers\/:id\/swarm\/|services\/:id\/(?:placement|image-transfers|swarm)$)/;

describe('OpenAPI route coverage (0.16 multi-node)', () => {
  it('every multi-node route has a ROUTE_SPECS entry, documented in the multiNode fragment', async () => {
    const { ROUTE_SPECS, SPEC_FRAGMENTS } = await import('../src/openapi/specs/index.js');
    const keys = liveRoutes()
      .map((r) => r.key)
      .filter((k) => NEW_016_ROUTE.test(k));
    expect(keys.filter((k) => !(k in ROUTE_SPECS)), 'undocumented multi-node routes').toEqual([]);
    expect(keys.filter((k) => !(k in SPEC_FRAGMENTS['multiNode']!)), 'multi-node routes documented outside specs/multiNode.ts').toEqual([]);
  });

  it('matches the multi-node paths and nothing older (keeps the check non-vacuous)', () => {
    for (const k of [
      'GET /v1/swarm',
      'POST /v1/swarm/init',
      'POST /v1/servers/:id/swarm/join',
      'PUT /v1/services/:id/placement',
      'GET /v1/services/:id/image-transfers',
      'GET /v1/deployments/:id/image-transfers',
      'GET /v1/services/:id/swarm',
    ]) {
      expect(NEW_016_ROUTE.test(k), k).toBe(true);
    }
    for (const k of ['GET /v1/servers', 'DELETE /v1/servers/:id', 'GET /v1/services/:id', 'GET /v1/orchestrators', 'GET /v1/volumes']) {
      expect(NEW_016_ROUTE.test(k), k).toBe(false);
    }
  });
});
// ── end 0.16 T1 ──

// ── 0.15 T5 access grants: guest cases ──
// A grant-only identity reaches A's covered resources at its granted role and
// nothing workspace-level, nor anything of B's (DESIGN §4.7).
describe('access grants: the grant-only guest (0.15)', () => {
  /** Routes on one service / database / project — what guestA's project grant covers. */
  const COVERED = /^\/v1\/(?:services|databases|projects)\/:id(?:\/|$)/;
  /** Workspace-level: a grant never reaches them, whatever its role. */
  const WORKSPACE_LEVEL = /^\/v1\/(?:workspaces\/:(?:id|wid)|labels\/:id|environments\/:id)(?:\/|$)/;
  const cases = Object.entries(MATRIX)
    .filter(([, r]) => !r.skip && isRoleFloor(r.floor))
    .map(([key, rule]) => {
      const [method, url] = key.split(' ') as [string, string];
      return { key, rule, verb: method === 'ALL' ? 'GET' : method, url };
    });
  /**
   * Covered routes whose MATRIX body asks for more than the project grant
   * gives; each has its own case below.
   */
  const OWN_CASE = new Set(['PATCH /v1/services/:id']);
  const build = (rule: Rule, verb: string, url: string, r: Res, child: Res = r) => ({
    url: `${fill(url, r, child)}${rule.query ? `?${rule.query(child)}` : ''}`,
    body: rule.body ? rule.body(child) : verb === 'GET' || verb === 'DELETE' ? undefined : {},
  });

  it('holds a member grant and no seat', async () => {
    const A = await seed('A');
    const seats = await db.query.workspaceMembers.findMany({ where: (m, { eq }) => eq(m.userId, ids.guestA) });
    expect(seats).toEqual([]);
    const grant = await db.query.accessGrants.findFirst({ where: (g, { eq }) => eq(g.id, A.ws) });
    expect(grant).toMatchObject({ userId: ids.guestA, projectId: A.project, environmentId: null, role: 'member' });
  });

  it('edits a covered service, but cannot move it into an environment no grant names', async () => {
    const A = await seed('A');
    // The MATRIX body re-selects A's environment: selecting E needs a seat in
    // E's workspace or a grant on E (DESIGN §4.2) — a project grant is neither.
    let m = await mark();
    const lane = await call('guestA', 'PATCH', `/v1/services/${A.service}`, { healthPath: '/healthz', environmentId: A.environment });
    expect(lane.status, errorText(lane)).toBe(403);
    expect(errorText(lane)).toMatch(/access to this environment/);
    expect(await writesSince(m)).toEqual([]);
    m = await mark();
    const edit = await call('guestA', 'PATCH', `/v1/services/${A.service}`, { healthPath: '/healthz' });
    expect(edit.status, errorText(edit)).toBe(200);
    expect(await writesSince(m)).toContain('services');
  });

  it('creates no database, even in the granted project (DESIGN §4.1: guests create nothing)', async () => {
    const A = await seed('A');
    for (const r of [A, B]) {
      const m = await mark();
      const res = await call('guestA', 'POST', '/v1/databases', { name: uniq(A, 'db'), engine: 'postgres', projectId: r.project });
      // The refusal any non-member gets.
      expect(res.status, errorText(res)).toBe(403);
      expect(errorText(res)).toBe('Insufficient role for this workspace');
      expect(await writesSince(m)).toEqual([]);
    }
  });

  it('sees its grant and guest workspace in /v1/access/me, and A’s project in /v1/projects', async () => {
    const A = await seed('A');
    const me = await call('guestA', 'GET', '/v1/access/me');
    expect(me.status).toBe(200);
    const body = JSON.parse(me.body) as { grants: Array<{ id: number; isGuest: boolean }>; guestWorkspaces: Array<{ id: number }> };
    expect(body.grants.find((g) => g.id === A.ws)).toMatchObject({ isGuest: true });
    expect(body.guestWorkspaces.map((w) => w.id)).toContain(A.ws);
    const projects = JSON.parse((await call('guestA', 'GET', '/v1/projects')).body) as Array<{ id: number }>;
    expect(projects.map((p) => p.id)).toContain(A.project);
    expect(projects.map((p) => p.id)).not.toContain(B.project);
  });

  for (const { key, rule, verb, url } of cases) {
    const floor = rule.floor as Role;
    if (OWN_CASE.has(key)) continue;
    if (COVERED.test(url) && RANK[floor] <= RANK.member && !rule.noPositive) {
      it(`reaches ${key} (member grant, "${floor}" floor)`, async () => {
        const A = await seed('A');
        const { url: u, body } = build(rule, verb, url, A);
        const res = await call('guestA', verb, u, body);
        // The same test as the matrix's at-floor call: past authz is enough (a
        // stubbed host call may still fail the request after it).
        const refused = res.status === 401 || res.status === 403 || (res.status === 404 && !rule.allow404);
        expect(refused, `${key}: ${res.status} (${errorText(res)})`).toBe(false);
      });
    } else if (COVERED.test(url) || WORKSPACE_LEVEL.test(url)) {
      it(`is refused ${key} (${COVERED.test(url) ? `"${floor}" floor, above the grant` : 'workspace-level'})`, async () => {
        const A = await seed('A');
        const { url: u, body } = build(rule, verb, url, A);
        const m = await mark();
        const res = await call('guestA', verb, u, body);
        expect([403, 404], `${key}: ${res.status} (${errorText(res)})`).toContain(res.status);
        expect(await writesSince(m), key).toEqual([]);
      });
    }
    if (paramCount(url) > 0) {
      it(`gets nothing of B's from ${key}`, async () => {
        await seed('A');
        const { url: u, body } = build(rule, verb, url, B);
        const m = await mark();
        const res = await call('guestA', verb, u, body);
        expect([403, 404], `${key}: ${res.status} (${errorText(res)})`).toContain(res.status);
        expect(res.body.includes(MARK_B) && res.status < 300, key).toBe(false);
        expect(await writesSince(m), key).toEqual([]);
      });
    }
  }
});
// ── end 0.15 T5 ──
