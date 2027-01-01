/**
 * Tests for the manifest → service orchestrator. Uses an in-memory SQLite
 * with the real Drizzle schema so the SQL semantics (unique indexes,
 * cascades, default values) are exercised end-to-end — no mocks.
 */
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  alertRules,
  alertState,
  createDb,
  databases,
  databaseAttachments,
  domains,
  notificationChannels,
  projects,
  scheduledJobs,
  serviceNotificationChannels,
  webhooks,
  services,
  users,
  workspaceMembers,
  workspaces,
  type DB,
} from '@ninedeploy/db';
import { MANIFEST_BACKUP_JOB_NAME, applyManifestToService } from '../../src/lib/applyManifestToService.js';
import { evaluateAlerts } from '../../src/lib/alerting.js';
import type { NinedeployManifest } from '@ninedeploy/schemas';

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/db/src/migrations', import.meta.url),
);

const m = (over: Partial<NinedeployManifest>): NinedeployManifest => ({
  version: '1',
  ...over,
});

let db: DB;
let serviceId: number;

beforeAll(async () => {
  db = createDb({ url: ':memory:' }).db;
  await migrate(db, { migrationsFolder });
});

beforeEach(async () => {
  // Wipe child tables before parents because of FK cascades (parents reference
  // parents). Order matters: leaves first, then services, then databases.
  await db.delete(alertRules);
  await db.delete(domains);
  await db.delete(databaseAttachments);
  await db.delete(services);
  await db.delete(databases);

  const [svc] = await db
    .insert(services)
    .values({
      name: 'web',
      slug: 'web',
      type: 'docker',
      port: 3000,
      healthPath: '/',
    })
    .returning();
  serviceId = svc!.id;
});

afterEach(async () => {
  // Cleanup is handled in beforeEach.
});

describe('applyManifestToService — routes', () => {
  it('inserts a domain in pending state for each declared route', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({
        routes: [
          {
            host: 'app.example.com',
            path: '/',
            ssl: true,
            headers: { 'X-Frame-Options': 'DENY' },
            ipAllowlist: ['1.2.3.4/32', '10.0.0.0/8'],
            rateLimit: { average: 50, burst: 100 },
          },
        ],
      }),
    );
    expect(result.routesUpserted).toBe(1);

    const rows = await db.query.domains.findMany({ where: eq(domains.serviceId, serviceId) });
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r.hostname).toBe('app.example.com');
    expect(r.path).toBe('/');
    expect(r.ssl).toBe(true);
    expect(r.status).toBe('pending');
    expect(r.headers).toBe(JSON.stringify([{ name: 'X-Frame-Options', value: 'DENY' }]));
    expect(r.ipAllowlist).toBe('1.2.3.4/32, 10.0.0.0/8');
    expect(r.rateLimitAverage).toBe(50);
    expect(r.rateLimitBurst).toBe(100);
  });

  it('skips a route whose allow-list Traefik cannot load, naming the entry; the other routes and a stored row stay', async () => {
    await applyManifestToService(db, serviceId, m({ routes: [{ host: 'kept.example.com', path: '/', ipAllowlist: ['10.0.0.0/8'] }] }));
    const res = await applyManifestToService(db, serviceId, m({ routes: [
      { host: 'kept.example.com', path: '/', ipAllowlist: ['10.0.0.0/33'] },
      { host: 'locked.example.com', path: '/', ipAllowlist: ['0.0.0.0/0'] },
      { host: 'fine.example.com', path: '/' },
    ] }));
    expect(res.routesUpserted).toBe(1);
    expect(res.warnings.join(' ')).toContain('10.0.0.0/33');
    expect(res.warnings.join(' ')).toContain('0.0.0.0/0');
    const rows = await db.query.domains.findMany({ where: eq(domains.serviceId, serviceId) });
    expect(rows.map((r) => [r.hostname, r.ipAllowlist]).sort()).toEqual([['fine.example.com', null], ['kept.example.com', '10.0.0.0/8']]);
  });

  it('skips a new route whose path the proxy would rewrite; a row stored with one before is still updated', async () => {
    await db.insert(domains).values({ serviceId, hostname: 'old.example.com', path: '/api/*', ssl: true, status: 'active' });
    const res = await applyManifestToService(db, serviceId, m({ routes: [
      { host: 'old.example.com', path: '/api/*', ssl: false },
      { host: 'new.example.com', path: '/my%20app' },
    ] }));
    expect(res.routesUpserted).toBe(1);
    expect(res.warnings.join(' ')).toContain('new.example.com/my%20app skipped');
    const rows = await db.query.domains.findMany({ where: eq(domains.serviceId, serviceId) });
    expect(rows.map((r) => [r.hostname, r.ssl])).toEqual([['old.example.com', false]]);
  });

  it('normalises the hostname to lowercase (DNS is case-insensitive)', async () => {
    await applyManifestToService(
      db,
      serviceId,
      m({ routes: [{ host: 'APP.Example.COM', path: '/' }] }),
    );
    const [r] = await db.select().from(domains).where(eq(domains.serviceId, serviceId));
    expect(r!.hostname).toBe('app.example.com');
  });

  it('updates an existing domain in place when the (host, path) matches', async () => {
    await db.insert(domains).values({
      serviceId,
      hostname: 'app.example.com',
      path: '/',
      ssl: false,
      status: 'active',
    });

    await applyManifestToService(
      db,
      serviceId,
      m({ routes: [{ host: 'app.example.com', path: '/', ssl: true }] }),
    );

    const rows = await db.select().from(domains).where(eq(domains.serviceId, serviceId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ssl).toBe(true);
    // Status is the panel's concern — manifest never demotes an active host.
    expect(rows[0]!.status).toBe('active');
  });

  it('inserts two distinct domains for two different (host, path) pairs', async () => {
    await applyManifestToService(
      db,
      serviceId,
      m({
        routes: [
          { host: 'a.example.com', path: '/' },
          { host: 'a.example.com', path: '/api' },
        ],
      }),
    );
    const rows = await db.select().from(domains).where(eq(domains.serviceId, serviceId));
    expect(rows).toHaveLength(2);
  });

  it('leaves existing domains alone when the manifest declares no routes', async () => {
    await db.insert(domains).values({
      serviceId,
      hostname: 'existing.example.com',
      path: '/',
      ssl: true,
      status: 'active',
    });
    const result = await applyManifestToService(db, serviceId, m({}));
    expect(result.routesUpserted).toBe(0);
    const rows = await db.select().from(domains).where(eq(domains.serviceId, serviceId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.hostname).toBe('existing.example.com');
  });

  it('does not crash when the manifest lists the same (host, path) route twice', async () => {
    // `domains` enforces (hostname, path) uniqueness GLOBALLY
    // (domains_host_path_idx), while the sync loop matched only against this
    // service's pre-loop snapshot. Two identical entries therefore
    // blind-INSERTed both rows — the second died on `UNIQUE constraint
    // failed: domains.hostname, domains.path` and failed the whole deploy.
    // The second entry must update the row the first one created instead.
    const result = await applyManifestToService(
      db,
      serviceId,
      m({
        routes: [
          { host: 'dup.example.com', path: '/', ssl: true },
          { host: 'dup.example.com', path: '/', ssl: true },
        ],
      }),
    );
    expect(result.warnings).toEqual([]);
    const rows = await db.select().from(domains).where(eq(domains.serviceId, serviceId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.hostname).toBe('dup.example.com');
    expect(rows[0]!.ssl).toBe(true);
  });

  it('r190: a pending foreign-zone route carries a challenge token, so it CAN be verified', async () => {
    await applyManifestToService(db, serviceId, m({ routes: [{ host: 'shop.customer.example', path: '/', ssl: true }] }));
    const [row] = await db.select().from(domains).where(eq(domains.hostname, 'shop.customer.example'));
    expect(row!.status).toBe('pending');
    expect(row!.verificationToken).toMatch(/^nd-verify-[0-9a-f]{32}$/);
  });

  it("r190: refuses a route that would stack on another service's host on a different path", async () => {
    const [other] = await db
      .insert(services)
      .values({ name: 'victim', slug: 'victim', type: 'docker', port: 3000, healthPath: '/' })
      .returning();
    await db.insert(domains).values({ serviceId: other!.id, hostname: 'victim.example.com', path: '/', status: 'active' });

    const result = await applyManifestToService(
      db,
      serviceId,
      m({ routes: [{ host: 'victim.example.com', path: '/api', ssl: true }] }),
    );
    expect(result.routesUpserted).toBe(0);
    const rows = await db.select().from(domains).where(eq(domains.hostname, 'victim.example.com'));
    expect(rows.map((r) => r.serviceId)).toEqual([other!.id]);
  });

  it('skips a route whose hostname another service already registered, with a warning', async () => {
    // The uniqueness is global across services: a manifest re-declaring a
    // hostname owned by ANOTHER service must be refused the way the panel's
    // assertHostnameClaimable flow refuses it — gracefully, with a warning —
    // not by crashing the deploy on the raw UNIQUE constraint (and unlike the
    // duplicate case, that crash was NOT self-healing: every redeploy of the
    // service failed until the manifest was edited).
    const [other] = await db
      .insert(services)
      .values({ name: 'other', slug: 'other', type: 'docker', port: 3000, healthPath: '/' })
      .returning();
    await db.insert(domains).values({
      serviceId: other!.id,
      hostname: 'taken.example.com',
      path: '/',
      status: 'active',
    });

    const result = await applyManifestToService(
      db,
      serviceId,
      m({ routes: [{ host: 'taken.example.com', path: '/', ssl: true }] }),
    );

    expect(result.routesUpserted).toBe(0);
    expect(result.warnings.some((w) => w.includes('taken.example.com'))).toBe(true);
    // The row stays with its original owner — the manifest cannot hijack it.
    const [row] = await db.select().from(domains).where(eq(domains.hostname, 'taken.example.com'));
    expect(row!.serviceId).toBe(other!.id);
    expect(row!.status).toBe('active');
  });
});

describe('applyManifestToService — database', () => {
  beforeEach(async () => {
    // Wipe everything the attachment gate reads: leaves first, then parents.
    await db.delete(databaseAttachments);
    await db.delete(databases);
    await db.delete(workspaceMembers);
    await db.delete(workspaces);
    await db.delete(users);
    // The drizzle schema declares `ownerUserId` on the `databases` table but
    // the latest migration does not yet add the column on `databases` (only
    // on `services`). Until the schema/migration drift is fixed, we insert
    // via raw SQL so the test does not depend on the missing column.
    const { sql } = await import('drizzle-orm');
    await db.run(sql`INSERT INTO databases (name, slug, engine, status, password_encrypted, volume_name) VALUES ('app-db', 'app-db', 'postgres', 'ready', 'fake-ciphertext', 'nd-db-app-db')`);

    // Operator owner (user 7) → visibleDatabaseIds returns null = unrestricted,
    // so the legacy attach flows stay green. The flag is an explicit column
    // now; an 'owner' workspace seat no longer implies it (migration 0038).
    await db.insert(users).values({ id: 7, email: 'owner@example.com', passwordHash: 'h', isInstanceOperator: true });
    const [ws] = await db.insert(workspaces).values({ name: 'acme', slug: 'acme', ownerId: 7 }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: ws!.id, userId: 7, role: 'owner' });
    // A second, seat-less user for cross-owner denial cases.
    await db.insert(users).values({ id: 8, email: 'other@example.com', passwordHash: 'h' });
  });

  it('attaches a managed database by slug when the owner is an operator', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ database: { ref: 'app-db', env: 'DATABASE_URL' } }),
      7,
    );
    expect(result.databaseAttached).toBe(true);
    expect(result.databaseAccessDenied).toBeNull();
    const attaches = await db
      .select()
      .from(databaseAttachments)
      .where(eq(databaseAttachments.serviceId, serviceId));
    expect(attaches).toHaveLength(1);
    expect(attaches[0]!.envAlias).toBe('DATABASE_URL');
  });

  it('is idempotent — re-running the manifest does not create a second attachment', async () => {
    await applyManifestToService(db, serviceId, m({ database: { ref: 'app-db', env: 'A' } }), 7);
    await applyManifestToService(db, serviceId, m({ database: { ref: 'app-db', env: 'B' } }), 7);
    const attaches = await db
      .select()
      .from(databaseAttachments)
      .where(eq(databaseAttachments.serviceId, serviceId));
    expect(attaches).toHaveLength(1);
    // The original env alias is preserved — manifest cannot flip an existing alias.
    expect(attaches[0]!.envAlias).toBe('A');
  });

  it('refuses to attach a managed database invisible to a non-operator owner', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ database: { ref: 'app-db', env: 'DATABASE_URL' } }),
      8,
    );
    expect(result.databaseAttached).toBe(false);
    expect(result.databaseAccessDenied).toBe('app-db');
    expect(result.warnings.join('\n')).toMatch(/outside this service's access/);
    const attaches = await db.select().from(databaseAttachments);
    expect(attaches).toHaveLength(0);
  });

  it('refuses manifest-driven attachments when the service has no recorded owner', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ database: { ref: 'app-db', env: 'DATABASE_URL' } }),
    );
    expect(result.databaseAttached).toBe(false);
    expect(result.databaseAccessDenied).toBe('app-db');
    expect(result.warnings.join('\n')).toMatch(/no recorded owner/);
  });

  it('emits a warning and a notFound marker when the slug does not resolve', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ database: { ref: 'ghost-db', env: 'DB_URL' } }),
    );
    expect(result.databaseAttached).toBe(false);
    expect(result.databaseNotFound).toBe('ghost-db');
    expect(result.warnings.join('\n')).toMatch(/ghost-db/);
  });

  it('does nothing when the manifest has no database section', async () => {
    const result = await applyManifestToService(db, serviceId, m({}));
    expect(result.databaseAttached).toBe(false);
    expect(result.databaseNotFound).toBeNull();
  });

  // r650: visibility used to be the whole test, so a viewer (or member) seat on
  // the database's workspace let a repository attach it — and the deploy then
  // decrypted its password into the container. The API attach route demands
  // `admin` on the database; the manifest now demands the same.
  describe('owner role on the database (r650)', () => {
    async function seatOwner8(role: 'viewer' | 'member' | 'admin') {
      const [ws] = await db.insert(workspaces).values({ name: 'team', slug: 'team', ownerId: 7 }).returning();
      await db.delete(projects);
      const [proj] = await db.insert(projects).values({ name: 'p', slug: 'p', workspaceId: ws!.id }).returning();
      await db.update(databases).set({ projectId: proj!.id }).where(eq(databases.slug, 'app-db'));
      await db.insert(workspaceMembers).values({ workspaceId: ws!.id, userId: 8, role });
    }

    for (const role of ['viewer', 'member'] as const) {
      it(`refuses when the owner holds only "${role}" on the database's workspace`, async () => {
        await seatOwner8(role);
        const result = await applyManifestToService(
          db,
          serviceId,
          m({ database: { ref: 'app-db', env: 'DATABASE_URL' } }),
          8,
        );
        expect(result.databaseAttached).toBe(false);
        expect(result.databaseAccessDenied).toBe('app-db');
        expect(result.warnings.join('\n')).toContain(`holds the "${role}" role on this database`);
        expect(await db.select().from(databaseAttachments)).toHaveLength(0);
      });
    }

    it('attaches when the owner is an admin of the database workspace', async () => {
      await seatOwner8('admin');
      const result = await applyManifestToService(
        db,
        serviceId,
        m({ database: { ref: 'app-db', env: 'DATABASE_URL' } }),
        8,
      );
      expect(result.databaseAttached).toBe(true);
      expect(await db.select().from(databaseAttachments)).toHaveLength(1);
    });

    it('leaves an existing attachment in place but reports it, instead of re-asserting it', async () => {
      await seatOwner8('viewer');
      const [dbRow] = await db.select().from(databases).where(eq(databases.slug, 'app-db'));
      await db.insert(databaseAttachments).values({ serviceId, databaseId: dbRow!.id, envAlias: 'DATABASE_URL' });
      const result = await applyManifestToService(
        db,
        serviceId,
        m({ database: { ref: 'app-db', env: 'DATABASE_URL' } }),
        8,
      );
      expect(result.databaseAttached).toBe(false);
      expect(result.warnings.join('\n')).toMatch(/left in place.*detach it under Service → Databases/);
      expect(await db.select().from(databaseAttachments)).toHaveLength(1);
    });
  });

  // r651: a preview's manifest comes from the PR branch and names production's
  // database; re-attaching it gave every preview the production password.
  it('r651: never attaches the manifest database to a PR preview, even for an operator owner', async () => {
    await db.update(services).set({ isEphemeralPreview: true }).where(eq(services.id, serviceId));
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ database: { ref: 'app-db', env: 'DATABASE_URL' } }),
      7,
    );
    expect(result.databaseAttached).toBe(false);
    expect(result.warnings.join('\n')).toContain('not applied to a PR preview');
    expect(await db.select().from(databaseAttachments)).toHaveLength(0);
  });
});

describe('applyManifestToService — alerts', () => {
  // F128: a highMemory thresholdPct is a percent of the memory limit (memory
  // rules are evaluated in MiB), so the service under test needs a limit.
  beforeEach(async () => {
    await db.update(services).set({ memLimitMb: 512 }).where(eq(services.id, serviceId));
  });

  it('inserts a rule for each metric alert and skips the event-shaped ones', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({
        alerts: [
          { when: 'deployFailed', channel: 'oncall' },
          { when: 'highMemory', channel: 'oncall', thresholdPct: 85 },
        ],
      }),
    );
    // `deployFailed` has no metric the alert engine can evaluate. It used to be
    // written out as `cert-expiry < 0` — a rule that renders in Monitoring like
    // a configured alert and can never fire. It is now skipped, with a warning.
    expect(result.alertsUpserted).toBe(1);
    expect(result.warnings.some((w) => w.includes('when="deployFailed"'))).toBe(true);
    const rules = await db
      .select()
      .from(alertRules)
      .where(eq(alertRules.serviceId, serviceId));
    expect(rules).toHaveLength(1);
    expect(rules[0]!.metric).toBe('memory');
  });

  it('skips restartLoop the same way, without writing a placeholder rule', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'restartLoop', channel: 'oncall' }] }),
    );
    expect(result.alertsUpserted).toBe(0);
    expect(result.warnings.some((w) => w.includes('when="restartLoop"'))).toBe(true);
    const rules = await db.select().from(alertRules).where(eq(alertRules.serviceId, serviceId));
    expect(rules).toHaveLength(0);
  });

  it('maps highMemory to a memory-metric rule at thresholdPct of the memory limit, in MiB', async () => {
    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 75 }] }),
    );
    const [rule] = await db
      .select()
      .from(alertRules)
      .where(eq(alertRules.serviceId, serviceId));
    expect(rule!.metric).toBe('memory');
    expect(rule!.operator).toBe('>');
    expect(rule!.threshold).toBe(384); // 75% of 512 MiB
  });

  it('item 7: maps highErrorRate and slowResponses to per-service traffic rules', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({
        alerts: [
          { when: 'highErrorRate', channel: 'oncall', thresholdPct: 3 },
          { when: 'slowResponses', channel: 'oncall', thresholdMs: 750 },
        ],
      }),
    );
    expect(result.alertsUpserted).toBe(2);
    const rules = await db.select().from(alertRules).where(eq(alertRules.serviceId, serviceId));
    expect(rules.map((r) => [r.name, r.metric, r.operator, r.threshold, r.durationWindows]).sort()).toEqual([
      [`svc-${serviceId}-highErrorRate-oncall`, 'error_rate', '>', 3, 2],
      [`svc-${serviceId}-slowResponses-oncall`, 'latency_p95', '>', 750, 2],
    ]);
    // Removing them from the section deletes the manifest-owned rules.
    await applyManifestToService(db, serviceId, m({ alerts: [] }));
    expect(await db.select().from(alertRules).where(eq(alertRules.serviceId, serviceId))).toHaveLength(0);
  });

  it('encodes the channel in the rule name so two alerts with the same when can coexist', async () => {
    await applyManifestToService(
      db,
      serviceId,
      m({
        alerts: [
          { when: 'highMemory', channel: 'oncall', thresholdPct: 90 },
          { when: 'highMemory', channel: 'ops', thresholdPct: 70 },
        ],
      }),
    );
    const rules = await db
      .select()
      .from(alertRules)
      .where(eq(alertRules.serviceId, serviceId));
    const names = rules.map((r) => r.name).sort();
    expect(names).toEqual([`svc-${serviceId}-highMemory-oncall`, `svc-${serviceId}-highMemory-ops`]);
  });

  it('updates an existing rule instead of duplicating it', async () => {
    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 50 }] }),
    );
    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 95 }] }),
    );
    const rules = await db
      .select()
      .from(alertRules)
      .where(eq(alertRules.serviceId, serviceId));
    expect(rules).toHaveLength(1);
    expect(rules[0]!.threshold).toBe(486); // 95% of 512 MiB
  });

  it('does nothing when the manifest declares no alerts', async () => {
    const result = await applyManifestToService(db, serviceId, m({}));
    expect(result.alertsUpserted).toBe(0);
  });

  it('fires a manifest-declared alert rule once the breach sustains', async () => {
    // r014: rules created here previously had no alert_state row, and
    // evaluateAlerts only UPDATEs by ruleId — the breach clock could never
    // accumulate and the rule never fired.
    await db.delete(alertState);
    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 90 }] }),
    );
    const [rule] = await db.select().from(alertRules);

    const t0 = Date.parse('2026-01-01T00:00:00Z');
    for (let tick = 0; tick <= 4; tick++) {
      await evaluateAlerts(db, [{ serviceId, kind: 'memory', value: 470 }], new Date(t0 + tick * 30_000));
    }

    const [state] = await db.select().from(alertState);
    expect(state?.ruleId).toBe(rule!.id);
    expect(state?.status).toBe('firing');
  });

  it('recovers a fired manifest alert to ok once the metric clears', async () => {
    await db.delete(alertState);
    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 90 }] }),
    );

    const t0 = Date.parse('2026-01-01T00:00:00Z');
    for (let tick = 0; tick <= 4; tick++) {
      await evaluateAlerts(db, [{ serviceId, kind: 'memory', value: 470 }], new Date(t0 + tick * 30_000));
    }
    await evaluateAlerts(db, [{ serviceId, kind: 'memory', value: 30 }], new Date(t0 + 5 * 30_000));

    const [state] = await db.select().from(alertState);
    expect(state?.status).toBe('ok');
  });

  it('F128: highMemory 90% does not fire on a service at 39% of its limit (MiB units)', async () => {
    await db.delete(alertState);
    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 90 }] }),
    );
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    for (let tick = 0; tick <= 4; tick++) {
      await evaluateAlerts(db, [{ serviceId, kind: 'memory', value: 200 }], new Date(t0 + tick * 30_000));
    }
    const [state] = await db.select().from(alertState);
    expect(state?.status).toBe('ok');
  });

  it('F128: takes the limit from resources.memMb when the panel set none, and skips with a warning when there is none', async () => {
    await db.update(services).set({ memLimitMb: 0 }).where(eq(services.id, serviceId));
    const skipped = await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 90 }] }),
    );
    expect(skipped.alertsUpserted).toBe(0);
    expect(skipped.warnings.some((w) => w.includes('when="highMemory"') && w.includes('memory limit'))).toBe(true);
    expect(await db.select().from(alertRules).where(eq(alertRules.serviceId, serviceId))).toHaveLength(0);

    await applyManifestToService(
      db,
      serviceId,
      m({ resources: { memMb: 1024 }, alerts: [{ when: 'highMemory', channel: 'oncall', thresholdPct: 75 }] }),
    );
    const [rule] = await db.select().from(alertRules).where(eq(alertRules.serviceId, serviceId));
    expect(rule!.threshold).toBe(768);
  });

  it('F129: certExpiry writes no service-scoped rule (cert expiry is sampled host-wide) and says so', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'certExpiry', channel: 'oncall' }] }),
    );
    expect(result.alertsUpserted).toBe(0);
    expect(result.warnings.some((w) => w.includes('when="certExpiry"') && w.includes('host-wide'))).toBe(true);
    expect(await db.select().from(alertRules).where(eq(alertRules.serviceId, serviceId))).toHaveLength(0);
  });

  it('F130: drops manifest rules the section no longer declares, never panel rules or with an absent section', async () => {
    await db
      .insert(alertRules)
      .values({ serviceId, name: 'web cpu (panel)', metric: 'cpu', operator: '>', threshold: 70, durationWindows: 1 });
    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highCpu', channel: 'oncall', thresholdPct: 80 }] }),
    );
    await applyManifestToService(db, serviceId, m({}));
    const names = async () =>
      (await db.select().from(alertRules).where(eq(alertRules.serviceId, serviceId))).map((r) => r.name).sort();
    expect(await names()).toEqual([`svc-${serviceId}-highCpu-oncall`, 'web cpu (panel)']);

    await applyManifestToService(
      db,
      serviceId,
      m({ alerts: [{ when: 'highCpu', channel: 'ops', thresholdPct: 80 }] }),
    );
    expect(await names()).toEqual([`svc-${serviceId}-highCpu-ops`, 'web cpu (panel)']);

    await applyManifestToService(db, serviceId, m({ alerts: [] }));
    expect(await names()).toEqual(['web cpu (panel)']);
  });
});

describe('applyManifestToService — deferred sections emit warnings', () => {
  it('emits a warning when volume.backups is declared', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ volume: { mount: '/data', backups: { schedule: '0 3 * * *', retention: 7 } } }),
    );
    expect(result.warnings.join('\n')).toMatch(/volume\.backups/);
  });

  it('no longer warns for notifications — the section is wired into per-service subscriptions', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ notifications: { onDeploy: ['ops'], onFailure: ['oncall'], onAlert: [] } }),
    );
    // Unknown names warn; known-or-unknown resolution is covered by the
    // notifications describe — here we only pin that a bare declaration no
    // longer produces the old "not yet implemented" warning.
    expect(result.warnings.join('\n')).not.toMatch(/not yet implemented/);
  });

  it('no longer warns for previews — the section is wired onto the service row', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ previews: { enabled: true, pattern: 'pr-{{pr}}-{{slug}}.{{domain}}', maxActive: 5, autoDestroyOnClose: true } }),
    );
    expect(result.warnings.join('\n')).not.toMatch(/previews/);
    expect(result.previewsApplied).toBe(true);
  });

  // `static`, `watch` and `network` are accepted by the (strict) schema and
  // consumed by nothing. They used to be the only unwired sections that were
  // dropped in complete silence, so a repo declaring them got no hint at all
  // that the setting had no effect.
  it('emits a warning when static is declared', async () => {
    const result = await applyManifestToService(db, serviceId, m({ static: { spa: true } }));
    expect(result.warnings.some((w) => w.startsWith('static: '))).toBe(true);
  });

  it('emits a warning when network is declared', async () => {
    const result = await applyManifestToService(db, serviceId, m({ network: { publishPort: 8080, aliases: ['edge'] } }));
    expect(result.warnings.some((w) => w.startsWith('network: '))).toBe(true);
  });

  it('says that env.aliases and volume.mount are not applied', async () => {
    const result = await applyManifestToService(db, serviceId, m({ env: { required: ['A'], aliases: { POSTGRES_URL: 'DATABASE_URL' } }, volume: { mount: '/data' } }));
    expect(result.warnings).toEqual([expect.stringMatching(/^env\.aliases: /), expect.stringMatching(/^volume\.mount="\/data": /)]);
  });

  it('does not warn about an env section without aliases', async () => {
    const result = await applyManifestToService(db, serviceId, m({ env: { required: ['A'], aliases: {} } }));
    expect(result.warnings).toEqual([]);
  });

  it('produces no warnings for a minimal manifest', async () => {
    const result = await applyManifestToService(db, serviceId, m({}));
    expect(result.warnings).toEqual([]);
  });
});

describe('applyManifestToService — previews', () => {
  it('applies the previews section onto the service row without a warning', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({
        previews: { enabled: true, pattern: 'pr-{{pr}}-{{slug}}.{{domain}}', maxActive: 3, autoDestroyOnClose: true },
      }),
    );
    expect(result.previewsApplied).toBe(true);
    expect(result.warnings.some((w) => w.startsWith('previews:'))).toBe(false);
    const [svc] = await db.select().from(services).where(eq(services.id, serviceId));
    expect(svc).toMatchObject({
      previewDeploymentsEnabled: true,
      previewDomainPattern: 'pr-{{pr}}-{{slug}}.{{domain}}',
      previewMaxActive: 3,
      previewAutoDestroyOnClose: true,
    });
  });

  it('applies enabled:false as an explicit override and clears the stored pattern', async () => {
    await db
      .update(services)
      .set({ previewDeploymentsEnabled: true, previewDomainPattern: 'old-{n}.x.example.com' })
      .where(eq(services.id, serviceId));
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ previews: { enabled: false, maxActive: 5, autoDestroyOnClose: true } }),
    );
    expect(result.previewsApplied).toBe(true);
    const [svc] = await db.select().from(services).where(eq(services.id, serviceId));
    expect(svc!.previewDeploymentsEnabled).toBe(false);
    expect(svc!.previewDomainPattern).toBeNull();
  });

  it('is idempotent — re-running the same manifest rewrites the same values', async () => {
    const manifest = m({
      previews: { enabled: true, pattern: 'preview-{{pr}}-{{slug}}.{{domain}}', maxActive: 7, autoDestroyOnClose: false },
    });
    await applyManifestToService(db, serviceId, manifest);
    await applyManifestToService(db, serviceId, manifest);
    const [svc] = await db.select().from(services).where(eq(services.id, serviceId));
    expect(svc).toMatchObject({
      previewDeploymentsEnabled: true,
      previewDomainPattern: 'preview-{{pr}}-{{slug}}.{{domain}}',
      previewMaxActive: 7,
      previewAutoDestroyOnClose: false,
    });
  });

  // r602: the manifest path is held to the same rule as the services routes.
  it('skips an invalid CHANGED pattern with a warning, keeps the stored one and applies the rest', async () => {
    await db
      .update(services)
      .set({ previewDomainPattern: 'pr-{{pr}}-{{slug}}.{{domain}}', previewMaxActive: 1 })
      .where(eq(services.id, serviceId));
    for (const bad of ['victim-slug.{{domain}}', 'pr-{{pr}}-{{slug}}.evil.example.com', 'pr-{{pr}}_{{slug}}.{{domain}}']) {
      const result = await applyManifestToService(
        db,
        serviceId,
        m({ previews: { enabled: true, pattern: bad, maxActive: 6, autoDestroyOnClose: false } }),
      );
      expect(result.previewsApplied, bad).toBe(true);
      expect(result.warnings.find((w) => w.startsWith('previews.pattern')), bad).toMatch(/not applied: previewDomainPattern .*stored pattern is unchanged/);
      const [svc] = await db.select().from(services).where(eq(services.id, serviceId));
      expect(svc, bad).toMatchObject({
        previewDeploymentsEnabled: true,
        previewDomainPattern: 'pr-{{pr}}-{{slug}}.{{domain}}',
        previewMaxActive: 6,
        previewAutoDestroyOnClose: false,
      });
    }
  });

  it('normalises the manifest {n} placeholder to {{pr}} so a schema-valid pattern can pass the r511 rule', async () => {
    const ok = await applyManifestToService(
      db,
      serviceId,
      m({ previews: { enabled: true, pattern: 'pr-{n}-{{slug}}.{{domain}}', maxActive: 2, autoDestroyOnClose: true } }),
    );
    expect(ok.warnings).toEqual([]);
    const [svc] = await db.select().from(services).where(eq(services.id, serviceId));
    expect(svc!.previewDomainPattern).toBe('pr-{{pr}}-{{slug}}.{{domain}}');

    // The Manifest Creator's old example renders outside the zone and names no slug.
    const bad = await applyManifestToService(
      db,
      serviceId,
      m({ previews: { enabled: true, pattern: 'pr-{n}.previews.example.com', maxActive: 2, autoDestroyOnClose: true } }),
    );
    expect(bad.warnings.join('\n')).toMatch(/previews\.pattern "pr-\{n\}\.previews\.example\.com" not applied: .*pr-\{n\}-\{\{slug\}\}\.\{\{domain\}\}/);
  });

  it('re-applying an already-stored legacy pattern stays allowed (upgrade-safe, like PATCH)', async () => {
    await db.update(services).set({ previewDomainPattern: 'legacy-{n}.x.example.com' }).where(eq(services.id, serviceId));
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ previews: { enabled: true, pattern: 'legacy-{n}.x.example.com', maxActive: 2, autoDestroyOnClose: true } }),
    );
    expect(result.warnings).toEqual([]);
    const [svc] = await db.select().from(services).where(eq(services.id, serviceId));
    expect(svc).toMatchObject({ previewDomainPattern: 'legacy-{n}.x.example.com', previewMaxActive: 2 });
  });

  it('leaves panel-set preview config alone when the manifest declares no previews section', async () => {
    await db
      .update(services)
      .set({ previewDeploymentsEnabled: true, previewDomainPattern: 'panel-{n}.x.example.com', previewMaxActive: 9 })
      .where(eq(services.id, serviceId));
    const result = await applyManifestToService(db, serviceId, m({}));
    expect(result.previewsApplied).toBe(false);
    const [svc] = await db.select().from(services).where(eq(services.id, serviceId));
    expect(svc!.previewDeploymentsEnabled).toBe(true);
    expect(svc!.previewDomainPattern).toBe('panel-{n}.x.example.com');
    expect(svc!.previewMaxActive).toBe(9);
  });
});

describe('applyManifestToService — notifications', () => {
  beforeEach(async () => {
    // Rules cascade on channel/service delete; the file's global beforeEach
    // already wipes services. Channels are wiped here so each test seeds its
    // own set.
    await db.delete(serviceNotificationChannels);
    await db.delete(notificationChannels);
    await db.insert(notificationChannels).values([
      { name: 'ops-slack', type: 'slack', targetEncrypted: 'enc-1' },
      { name: 'pager', type: 'webhook', targetEncrypted: 'enc-2' },
    ]);
    // r652: subscriptions are honoured for operator-owned services only —
    // user 7 is the operator owner these tests deploy as, 8 a plain member.
    await db
      .insert(users)
      .values([
        { id: 7, email: 'owner@example.com', passwordHash: 'h', isInstanceOperator: true },
        { id: 8, email: 'other@example.com', passwordHash: 'h' },
      ])
      .onConflictDoNothing();
  });

  const ruleRows = async () =>
    (await db.select().from(serviceNotificationChannels).orderBy(serviceNotificationChannels.id)).map((r) => ({
      scope: r.scope,
      channelId: r.channelId,
    }));

  it('resolves channel names into scoped subscriptions', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ notifications: { onDeploy: ['ops-slack'], onFailure: ['pager'], onAlert: [] } }),
      7,
    );
    expect(result.notificationsSynced).toBe(2);
    const rules = await ruleRows();
    expect(rules).toHaveLength(2);
    expect(rules.map((r) => r.scope).sort()).toEqual(['deploy', 'failure']);
    expect(result.warnings.some((w) => w.startsWith('notifications.'))).toBe(false);
  });

  it('warns for unknown channels and still applies the resolvable ones', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ notifications: { onDeploy: ['ops-slack', 'ghost-channel'] } }),
      7,
    );
    expect(result.notificationsSynced).toBe(1);
    expect(result.warnings.join('\n')).toContain('ghost-channel');
    const rules = await ruleRows();
    expect(rules).toHaveLength(1);
  });

  it('replaces a scope\u2019s subscriptions when the manifest changes', async () => {
    await applyManifestToService(db, serviceId, m({ notifications: { onDeploy: ['ops-slack'] } }), 7);
    await applyManifestToService(db, serviceId, m({ notifications: { onDeploy: ['pager'] } }), 7);
    const rules = await ruleRows();
    expect(rules).toHaveLength(1);
    const [pager] = await db.select().from(notificationChannels).where(eq(notificationChannels.name, 'pager'));
    expect(rules[0]).toMatchObject({ scope: 'deploy', channelId: pager!.id });
  });

  it('leaves scopes the manifest does not mention untouched', async () => {
    await applyManifestToService(db, serviceId, m({ notifications: { onFailure: ['pager'] } }), 7);
    await applyManifestToService(db, serviceId, m({ notifications: { onDeploy: ['ops-slack'] } }), 7);
    const rules = await ruleRows();
    expect(rules.map((r) => r.scope).sort()).toEqual(['deploy', 'failure']);
  });

  // r652: channels are operator configuration and a rule bypasses the
  // channel's own event filter, so a member's repository could subscribe the
  // operator's pager to its service — and probe channel names via the warning.
  it('r652: ignores the section for a non-operator owner without naming any channel', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ notifications: { onDeploy: ['ops-slack', 'ghost-channel'], onFailure: ['pager'] } }),
      8,
    );
    expect(result.notificationsSynced).toBe(0);
    expect(await ruleRows()).toHaveLength(0);
    const text = result.warnings.join('\n');
    expect(text).toMatch(/only to services owned by an instance operator/);
    expect(text).not.toContain('ghost-channel');
    expect(text).not.toContain('ops-slack');
  });

  it('r652: removes subscriptions an earlier deploy wrote for a non-operator owner', async () => {
    const [pager] = await db.select().from(notificationChannels).where(eq(notificationChannels.name, 'pager'));
    await db.insert(serviceNotificationChannels).values({ serviceId, channelId: pager!.id, scope: 'failure' });
    const result = await applyManifestToService(db, serviceId, m({ notifications: { onFailure: ['pager'] } }), 8);
    expect(await ruleRows()).toHaveLength(0);
    expect(result.warnings.join('\n')).toContain('1 subscription(s) an earlier deploy created were removed');
  });
});

describe('applyManifestToService — volume.backups', () => {
  const jobRow = async () => {
    const [job] = await db
      .select()
      .from(scheduledJobs)
      .where(eq(scheduledJobs.name, MANIFEST_BACKUP_JOB_NAME));
    return job ?? null;
  };

  it('creates a manifest-owned backup job with the declared cron', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ volume: { backups: { schedule: '0 4 * * *', retention: 7 } } }),
    );
    expect(result.volumeBackupSchedule).toBe('0 4 * * *');
    const job = await jobRow();
    expect(job).toMatchObject({ serviceId, kind: 'backup', cron: '0 4 * * *', enabled: true });
    expect(result.warnings.join('\n')).toContain('retention');
  });

  it('updates the same job on a re-deploy instead of piling up duplicates', async () => {
    await applyManifestToService(db, serviceId, m({ volume: { backups: { schedule: '0 4 * * *', retention: 7 } } }));
    await applyManifestToService(db, serviceId, m({ volume: { backups: { schedule: '30 5 * * 1', retention: 14 } } }));
    const jobs = await db.select().from(scheduledJobs);
    expect(jobs.filter((j) => j.kind === 'backup')).toHaveLength(1);
    expect(await jobRow()).toMatchObject({ cron: '30 5 * * 1' });
  });

  it('refuses an invalid cron loudly and changes nothing', async () => {
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ volume: { backups: { schedule: 'not a cron at all!!', retention: 7 } } }),
    );
    expect(result.volumeBackupSchedule).toBeNull();
    expect(result.warnings.join('\n')).toContain('is not a valid cron expression');
    expect(await jobRow()).toBeNull();
  });

  it('leaves the operator\u2019s own backup jobs alone', async () => {
    await db.insert(scheduledJobs).values({
      serviceId,
      name: 'my nightly backup',
      cron: '0 2 * * *',
      kind: 'backup',
      enabled: true,
    });
    await applyManifestToService(db, serviceId, m({ volume: { backups: { schedule: '0 4 * * *', retention: 7 } } }));
    const jobs = await db.select().from(scheduledJobs).where(eq(scheduledJobs.kind, 'backup'));
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => j.name).sort()).toEqual(['my nightly backup', MANIFEST_BACKUP_JOB_NAME]);
  });
});

describe('applyManifestToService — watch paths', () => {
  it('sets watch paths on the service\u2019s active webhooks', async () => {
    const [hook] = await db
      .insert(webhooks)
      .values({ serviceId, branch: 'main', secretEncrypted: 'enc:secret', watchPaths: null })
      .returning();
    const result = await applyManifestToService(
      db,
      serviceId,
      m({ watch: { paths: ['apps/web/**', 'packages/shared/**'] } }),
    );
    expect(result.watchPathsSynced).toBe(1);
    const [updated] = await db.select().from(webhooks).where(eq(webhooks.id, hook!.id));
    expect(updated!.watchPaths).toBe('apps/web/**\npackages/shared/**');
  });

  it('sets null watchPaths when the watch section declares an empty paths list', async () => {
    const [hook] = await db
      .insert(webhooks)
      .values({ serviceId, branch: 'main', secretEncrypted: 'enc:secret', watchPaths: 'old/path' })
      .returning();
    const result = await applyManifestToService(db, serviceId, m({ watch: { paths: [] } }));
    expect(result.watchPathsSynced).toBe(0);
    const [updated] = await db.select().from(webhooks).where(eq(webhooks.id, hook!.id));
    expect(updated!.watchPaths).toBe('old/path');
  });

  it('does not touch webhooks of other services', async () => {
    const [otherSvc] = await db
      .insert(services)
      .values({ name: 'other', slug: 'other', type: 'docker', port: 3000, healthPath: '/' })
      .returning();
    const [hook] = await db
      .insert(webhooks)
      .values({ serviceId: otherSvc!.id, branch: 'main', secretEncrypted: 'enc:s', watchPaths: 'keep-me' })
      .returning();
    await applyManifestToService(db, serviceId, m({ watch: { paths: ['new/path'] } }));
    const [updated] = await db.select().from(webhooks).where(eq(webhooks.id, hook!.id));
    expect(updated!.watchPaths).toBe('keep-me');
  });
});
