import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { envVars, previewEnvVars, projects, services } from '@ninedeploy/db';
import type { FastifyPluginAsync } from 'fastify';
import { envImport, multilineDotenvValue, upsertEnvVar } from '@ninedeploy/schemas';
import { decrypt, encrypt } from '../lib/crypto.js';
import {
  assertProjectRole,
  assertServiceRole,
  type AuthedUser,
  loadProjectForUser,
  loadServiceForUser,
  projectScopeFilter,
  visibleServiceIdSet,
} from '../lib/resourceAccess.js';
import { badRequest, isUniqueViolation, notFound, parseId as num } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { assertMayWriteVaultRefs, hasVaultRef } from '../lib/vault.js';
import { assertMaySeeLaneSecrets, maySeeLaneSecrets } from '../lib/protectedLanes.js';

/**
 * Parse a .env-formatted string into key/value pairs. Handles `export`
 * prefixes, single/double-quoted values (over several lines too), `#`
 * comments, and blank lines.
 * Pure and exported for testing.
 */
export function parseDotEnv(content: string): Array<{ key: string; value: string; line: number }> {
  const out: Array<{ key: string; value: string; line: number }> = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const long = multilineDotenvValue(lines, i, lines[i]!.slice(lines[i]!.indexOf('=') + 1));
    if (long) {
      out.push({ key, value: long.value, line: i + 1 });
      i = long.end;
      continue;
    }
    // Strip matching surrounding quotes.
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    out.push({ key, value, line: i + 1 });
  }
  return out;
}

/**
 * 0.16.13: `hidden` — the service is in a protected lane and the caller is
 * not its admin. The value then reads '' like a secret's, and `hidden: true`
 * says why; the variable can still be overwritten.
 */
function serialize(e: Pick<typeof envVars.$inferSelect, 'id' | 'key' | 'valueEncrypted' | 'isSecret'>, hidden = false) {
  return {
    id: e.id,
    key: e.key,
    value: e.isSecret || hidden ? '' : decrypt(e.valueEncrypted),
    isSecret: e.isSecret,
    ...(hidden ? { hidden: true } : {}),
  };
}

/** Environment variable management for a service. Mounted under /services. */
export const envRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  /** True when the caller must not read this service's variable values (lib/protectedLanes.ts). */
  const hidden = async (svc: Parameters<typeof maySeeLaneSecrets>[1], user: AuthedUser): Promise<boolean> =>
    !(await maySeeLaneSecrets(app.db, svc, user));

  app.get('/:id/env', async (req) => {
    const id = num((req.params as { id: string }).id);
    const hide = await hidden(await loadServiceForUser(app.db, id, req.user!), req.user!);
    const rows = await app.db.query.envVars.findMany({ where: eq(envVars.serviceId, id), orderBy: (e, { asc }) => [asc(e.key)] });
    return rows.map((r) => serialize(r, hide));
  });

  app.post('/:id/env', async (req) => {
    const id = num((req.params as { id: string }).id);
    const input = upsertEnvVar.parse(req.body);
    // Existence check first: otherwise a bad service id surfaces as a
    // misleading "key already exists" (the FK violation is swallowed below).
    // Doubles as the ownership check for members.
    const svc = await loadServiceForUser(app.db, id, req.user!);
    // Environment variables are service configuration — `member`+ to write.
    await assertServiceRole(app.db, svc, req.user!, 'member');
    // r510: a vault reference resolves with the operator's instance-wide
    // token, so only services the operator allowed may carry one.
    await assertMayWriteVaultRefs(app.db, req.user!, { kind: 'service', service: svc }, [input.value]);
    if (input.overwriteExisting) {
      const existing = await app.db.query.envVars.findFirst({
        where: and(eq(envVars.serviceId, id), eq(envVars.key, input.key)),
      });
      if (existing) {
        const [updated] = await app.db
          .update(envVars)
          // isSecret is optional in the payload (the web omits it on inline
          // edits): defaulting it to false silently DEMOTED stored secrets to
          // plain vars — preserve the stored classification instead.
          .set({ valueEncrypted: encrypt(input.value), isSecret: input.isSecret ?? existing.isSecret })
          .where(and(eq(envVars.id, existing.id), eq(envVars.serviceId, id)))
          .returning();
        if (!updated) throw badRequest('Could not update existing env var');
        // r282: this replaces a (possibly secret) value exactly like PATCH
        // does, so it is audited the same way — key only, never the value.
        void audit(app.db, req.user!.id, 'env.update', `${svc.name}/${updated.key}`);
        return serialize(updated, await hidden(svc, req.user!));
      }
    }
    const [created] = await app.db
      .insert(envVars)
      .values({
        serviceId: id,
        scope: 'service',
        scopeKey: id,
        key: input.key,
        valueEncrypted: encrypt(input.value),
        isSecret: input.isSecret ?? false,
      })
      .returning()
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) return [] as typeof envVars.$inferSelect[];
        throw err;
      });
    if (!created) throw badRequest('Env var with that key already exists');
    void audit(app.db, req.user!.id, 'env.create', `${svc.name}/${created.key}`);
    return serialize(created, await hidden(svc, req.user!));
  });

  app.patch('/:id/env/:varId', async (req) => {
    const id = num((req.params as { id: string }).id);
    const varId = num((req.params as { varId: string }).varId);
    const target = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, target, req.user!, 'member');
    const input = upsertEnvVar.parse(req.body);
    await assertMayWriteVaultRefs(app.db, req.user!, { kind: 'service', service: target }, [input.value]);
    const existing = await app.db.query.envVars.findFirst({
      where: and(eq(envVars.id, varId), eq(envVars.serviceId, id)),
    });
    if (!existing) throw notFound('Env var not found');
    const [updated] = await app.db
      .update(envVars)
      // Omitted isSecret preserves the stored classification (see the POST
      // overwrite path) instead of demoting a secret to a plain var.
      .set({ valueEncrypted: encrypt(input.value), isSecret: input.isSecret ?? existing.isSecret })
      .where(and(eq(envVars.id, varId), eq(envVars.serviceId, id)))
      .returning();
    if (!updated) throw notFound('Env var not found');
    void audit(app.db, req.user!.id, 'env.update', `${target.name}/${updated.key}`);
    return serialize(updated, await hidden(target, req.user!));
  });

  app.delete('/:id/env/:varId', async (req) => {
    const id = num((req.params as { id: string }).id);
    const varId = num((req.params as { varId: string }).varId);
    const target = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, target, req.user!, 'member');
    const gone = await app.db
      .delete(envVars)
      .where(and(eq(envVars.id, varId), eq(envVars.serviceId, id)))
      .returning({ key: envVars.key });
    // r691: a variable id of ANOTHER service (or none) answered 200 — the
    // delete was scoped, but the caller was told it succeeded.
    if (!gone[0]) throw notFound('Environment variable not found');
    void audit(app.db, req.user!.id, 'env.delete', `${target.name}/${gone[0].key}`);
    return { ok: true };
  });

  /**
   * Bulk import from a .env-formatted string. Parses the content, upserts
   * each variable (overwrite on key collision), and returns a summary.
   * `member` floor — same as the individual upsert route.
   */
  app.post('/:id/env/import', async (req) => {
    const id = num((req.params as { id: string }).id);
    const input = envImport.parse(req.body ?? {});
    const svc = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, svc, req.user!, 'member');

    const pairs = parseDotEnv(input.content);
    // r510: refuse the whole import up front rather than half-applying it.
    await assertMayWriteVaultRefs(app.db, req.user!, { kind: 'service', service: svc }, pairs.map((p) => p.value));
    let imported = 0;
    const errors: Array<{ line: number; message: string }> = [];

    for (const { key, value, line } of pairs) {
      // F565: the same key/value caps as POST /:id/env — the parser applies
      // neither, so a 40 KB value or a 150-char key was stored here.
      const checked = upsertEnvVar.safeParse({ key, value });
      if (!checked.success) {
        const issue = checked.error.issues[0];
        errors.push({ line, message: `${issue?.path.join('.') || 'value'}: ${issue?.message ?? 'invalid'}` });
        continue;
      }
      try {
        const existing = await app.db.query.envVars.findFirst({
          where: and(eq(envVars.serviceId, id), eq(envVars.key, key)),
        });
        if (existing) {
          // F564: an explicit overwriteExisting:false keeps the stored value
          // (the line counts as skipped); omitted keeps the documented overwrite.
          if (input.overwriteExisting === false) continue;
          await app.db
            .update(envVars)
            .set({ valueEncrypted: encrypt(value), isSecret: input.isSecret ?? existing.isSecret })
            .where(and(eq(envVars.id, existing.id), eq(envVars.serviceId, id)));
        } else {
          await app.db.insert(envVars).values({
            serviceId: id,
            scope: 'service',
            scopeKey: id,
            key,
            valueEncrypted: encrypt(value),
            isSecret: input.isSecret ?? false,
          });
        }
        imported++;
      } catch (err) {
        errors.push({ line: line, message: err instanceof Error ? err.message : String(err) });
      }
    }

    const skipped = pairs.length - imported - errors.length;
    // F567: name the service like every other env mutation; counts only, never keys' values.
    void audit(app.db, req.user!.id, 'env.import', svc.name, { imported, skipped, errors: errors.length });
    return { imported, skipped: skipped, errors };
  });

  /**
   * Export non-secret env vars as a .env-formatted string for backup or
   * migration. Secret values are exported as empty strings (the key name is
   * preserved so the operator knows what to re-enter). `admin` floor — the
   * output contains decrypted plain-text values.
   */
  app.get('/:id/env/export', async (req) => {
    const id = num((req.params as { id: string }).id);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, svc, req.user!, 'admin');
    // 0.16.13: the creator of a service is its admin; a protected lane's
    // values are for the lane's admins only.
    await assertMaySeeLaneSecrets(app.db, svc, req.user!, 'variable values');
    const rows = await app.db.query.envVars.findMany({
      where: eq(envVars.serviceId, id),
      orderBy: (e, { asc }) => [asc(e.key)],
    });
    // F566: the output must read back verbatim through parseDotEnv (which
    // trims, strips one pair of matching outer quotes, and splits on lines).
    // Single quotes guard surrounding whitespace/quotes; a multi-line value
    // cannot be represented and is marked like a secret instead of being
    // split into extra (possibly injected) variables.
    const lines: string[] = [];
    const omitted: string[] = [];
    for (const r of rows.filter((r) => !r.isSecret)) {
      const value = decrypt(r.valueEncrypted);
      if (/[\r\n]/.test(value)) {
        omitted.push(`# ${r.key}=<multi-line value not exported>`);
        continue;
      }
      // One that opens with a quote is guarded too: unclosed, it could be read together with the lines after it.
      const guarded = value !== value.trim() || /^["']/.test(value);
      lines.push(`${r.key}=${guarded ? `'${value}'` : value}`);
    }
    const count = lines.length;
    lines.push(...omitted);
    for (const r of rows.filter((r) => r.isSecret)) {
      lines.push(`# ${r.key}=<secret>`);
    }
    const body = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    return { content: body, count };
  });

  // ── 0.12 preview-only env ──────────────────────────────────────────────
  // Values injected ONLY into this service's PR previews (engine/pipeline.ts
  // overlays them at preview deploy time), never into the service itself.
  // Stored in `preview_env_vars`, so no production env read can see them.
  // Same authorization as the service env routes above: viewer reads (secret
  // values masked), member writes. Sub-routes rather than a `?scope=` flag on
  // the routes above: a newer client talking to an older panel then gets a
  // 404 instead of the older panel silently writing a PRODUCTION variable.

  /** The parent service of a preview-env write, after the `member` gate. */
  const previewParentForWrite = async (id: number, user: AuthedUser) => {
    const svc = await loadServiceForUser(app.db, id, user);
    await assertServiceRole(app.db, svc, user, 'member');
    if (svc.isEphemeralPreview) {
      throw badRequest('A PR preview has no previews of its own — set preview-only values on its parent service');
    }
    return svc;
  };
  // A vault reference resolves with the instance-wide vault token, and a
  // preview never resolves one (r651 drops them at deploy) — refuse it at
  // write time instead of letting the operator find out from a deploy log.
  const refuseVaultRef = (value: string) => {
    if (hasVaultRef(value)) {
      throw badRequest('Vault references are not resolved for PR previews — store the preview value itself');
    }
  };

  app.get('/:id/env/preview', async (req) => {
    const id = num((req.params as { id: string }).id);
    const hide = await hidden(await loadServiceForUser(app.db, id, req.user!), req.user!);
    const rows = await app.db.query.previewEnvVars.findMany({
      where: eq(previewEnvVars.serviceId, id),
      orderBy: (e, { asc }) => [asc(e.key)],
    });
    return rows.map((r) => serialize(r, hide));
  });

  app.post('/:id/env/preview', async (req) => {
    const id = num((req.params as { id: string }).id);
    const input = upsertEnvVar.parse(req.body);
    const svc = await previewParentForWrite(id, req.user!);
    refuseVaultRef(input.value);
    if (input.overwriteExisting) {
      const existing = await app.db.query.previewEnvVars.findFirst({
        where: and(eq(previewEnvVars.serviceId, id), eq(previewEnvVars.key, input.key)),
      });
      if (existing) {
        const [updated] = await app.db
          .update(previewEnvVars)
          .set({ valueEncrypted: encrypt(input.value), isSecret: input.isSecret ?? existing.isSecret })
          .where(and(eq(previewEnvVars.id, existing.id), eq(previewEnvVars.serviceId, id)))
          .returning();
        if (!updated) throw badRequest('Could not update existing env var');
        // Key only, never the value — same as the service env routes.
        void audit(app.db, req.user!.id, 'env.preview.update', `${svc.name}/${updated.key}`);
        return serialize(updated, await hidden(svc, req.user!));
      }
    }
    const [created] = await app.db
      .insert(previewEnvVars)
      .values({
        serviceId: id,
        key: input.key,
        valueEncrypted: encrypt(input.value),
        isSecret: input.isSecret ?? false,
      })
      .returning()
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) return [] as typeof previewEnvVars.$inferSelect[];
        throw err;
      });
    if (!created) throw badRequest('Env var with that key already exists');
    void audit(app.db, req.user!.id, 'env.preview.create', `${svc.name}/${created.key}`);
    return serialize(created, await hidden(svc, req.user!));
  });

  app.patch('/:id/env/preview/:varId', async (req) => {
    const id = num((req.params as { id: string }).id);
    const varId = num((req.params as { varId: string }).varId);
    const svc = await previewParentForWrite(id, req.user!);
    const input = upsertEnvVar.parse(req.body);
    refuseVaultRef(input.value);
    const existing = await app.db.query.previewEnvVars.findFirst({
      where: and(eq(previewEnvVars.id, varId), eq(previewEnvVars.serviceId, id)),
    });
    if (!existing) throw notFound('Env var not found');
    const [updated] = await app.db
      .update(previewEnvVars)
      // Omitted isSecret preserves the stored classification (same rule as
      // the service-scope routes).
      .set({ valueEncrypted: encrypt(input.value), isSecret: input.isSecret ?? existing.isSecret })
      .where(and(eq(previewEnvVars.id, varId), eq(previewEnvVars.serviceId, id)))
      .returning();
    if (!updated) throw notFound('Env var not found');
    void audit(app.db, req.user!.id, 'env.preview.update', `${svc.name}/${updated.key}`);
    return serialize(updated, await hidden(svc, req.user!));
  });

  app.delete('/:id/env/preview/:varId', async (req) => {
    const id = num((req.params as { id: string }).id);
    const varId = num((req.params as { varId: string }).varId);
    const target = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, target, req.user!, 'member');
    const gone = await app.db
      .delete(previewEnvVars)
      .where(and(eq(previewEnvVars.id, varId), eq(previewEnvVars.serviceId, id)))
      .returning({ key: previewEnvVars.key });
    if (!gone[0]) throw notFound('Environment variable not found');
    void audit(app.db, req.user!.id, 'env.preview.delete', `${target.name}/${gone[0].key}`);
    return { ok: true };
  });
};

/** Shared (project-scope) env vars. Mounted under /projects. */
export const projectEnvRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/:id/env', async (req) => {
    const id = num((req.params as { id: string }).id);
    // Project-scope env is injected into the runtime environment of every
    // service in the project (engine/pipeline.ts), so reading or writing it
    // across tenants is config injection — gate every handler on membership.
    await loadProjectForUser(app.db, id, req.user!);
    const rows = await app.db.query.envVars.findMany({
      where: and(eq(envVars.scope, 'project'), eq(envVars.scopeKey, id)),
      orderBy: (e, { asc }) => [asc(e.key)],
    });
    return rows.map((r) => serialize(r));
  });

  app.post('/:id/env', async (req) => {
    const id = num((req.params as { id: string }).id);
    const project = await loadProjectForUser(app.db, id, req.user!);
    if (!req.user!.isOperator && project.workspaceId != null) {
      await assertProjectRole(app.db, project, req.user!, 'member');
    }
    const input = upsertEnvVar.parse(req.body);
    // r510: project env reaches every linked service's container.
    await assertMayWriteVaultRefs(app.db, req.user!, { kind: 'project', project }, [input.value]);
    const [created] = await app.db
      .insert(envVars)
      .values({
        serviceId: null,
        scope: 'project',
        scopeKey: id,
        key: input.key,
        valueEncrypted: encrypt(input.value),
        isSecret: input.isSecret ?? false,
      })
      .returning()
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) return [] as typeof envVars.$inferSelect[];
        throw err;
      });
    if (!created) throw badRequest('Env var with that key already exists');
    void audit(app.db, req.user!.id, 'env.create', `project:${project.name}/${created.key}`);
    return serialize(created);
  });

  app.patch('/:id/env/:varId', async (req) => {
    const id = num((req.params as { id: string }).id);
    const varId = num((req.params as { varId: string }).varId);
    const project = await loadProjectForUser(app.db, id, req.user!);
    if (!req.user!.isOperator && project.workspaceId != null) {
      await assertProjectRole(app.db, project, req.user!, 'member');
    }
    const input = upsertEnvVar.parse(req.body);
    await assertMayWriteVaultRefs(app.db, req.user!, { kind: 'project', project }, [input.value]);
    const existing = await app.db.query.envVars.findFirst({
      where: and(eq(envVars.id, varId), eq(envVars.scope, 'project'), eq(envVars.scopeKey, id)),
    });
    if (!existing) throw notFound('Env var not found');
    const [updated] = await app.db
      .update(envVars)
      // Omitted isSecret preserves the stored classification (same rule as
      // the service-scope routes).
      .set({ valueEncrypted: encrypt(input.value), isSecret: input.isSecret ?? existing.isSecret })
      .where(and(eq(envVars.id, varId), eq(envVars.scope, 'project'), eq(envVars.scopeKey, id)))
      .returning();
    if (!updated) throw notFound('Env var not found');
    void audit(app.db, req.user!.id, 'env.update', `project:${project.name}/${updated.key}`);
    return serialize(updated);
  });

  app.delete('/:id/env/:varId', async (req) => {
    const id = num((req.params as { id: string }).id);
    const varId = num((req.params as { varId: string }).varId);
    const project = await loadProjectForUser(app.db, id, req.user!);
    if (!req.user!.isOperator && project.workspaceId != null) {
      await assertProjectRole(app.db, project, req.user!, 'member');
    }
    const gone = await app.db
      .delete(envVars)
      .where(and(eq(envVars.id, varId), eq(envVars.scope, 'project'), eq(envVars.scopeKey, id)))
      .returning({ key: envVars.key });
    // r691: same as the service route — a miss is a 404, not a silent 200.
    if (!gone[0]) throw notFound('Environment variable not found');
    void audit(app.db, req.user!.id, 'env.delete', `project:${project.name}/${gone[0].key}`);
    return { ok: true };
  });
};

/** Cross-scope env key search: where is a given key defined? Mounted under /env. */
export const envSearchRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/search', async (req) => {
    const q = String((req.query as { q?: string }).q ?? '').trim();
    if (q.length < 1) return { results: [] };
    // r181: SQLite's LIKE has no default escape character, so the `\_` this
    // builds only works with an explicit ESCAPE — without it every key
    // containing `_` (DATABASE_URL, …) was unfindable.
    const needle = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const conditions: SQL[] = [sql`${envVars.key} LIKE ${needle} ESCAPE '\\'`];
    if (!req.user?.isOperator) {
      // Same visibility as the rest of /services: owned OR tagged into one of
      // the caller's workspaces (owner-only hid every team service), plus
      // project-scope variables of projects in those workspaces.
      const visible = [...((await visibleServiceIdSet(app.db, req.user!)) ?? [])];
      const projectFilter = await projectScopeFilter(app.db, req.user!);
      const visibleProjects = projectFilter
        ? (await app.db.select({ id: projects.id }).from(projects).where(projectFilter)).map((r) => r.id)
        : [];
      const reach: SQL[] = [];
      if (visible.length > 0) reach.push(and(eq(envVars.scope, 'service'), inArray(envVars.serviceId, visible))!);
      if (visibleProjects.length > 0) reach.push(and(eq(envVars.scope, 'project'), inArray(envVars.scopeKey, visibleProjects))!);
      if (reach.length === 0) return { results: [] };
      conditions.push(or(...reach)!);
    }
    const rows = await app.db
      .select({
        id: envVars.id,
        key: envVars.key,
        isSecret: envVars.isSecret,
        serviceId: envVars.serviceId,
        scope: envVars.scope,
        scopeKey: envVars.scopeKey,
        serviceName: services.name,
      })
      .from(envVars)
      .leftJoin(services, eq(services.id, envVars.serviceId))
      .where(and(...conditions))
      .limit(100);
    return {
      results: rows.map((r) => ({
        key: r.key,
        isSecret: r.isSecret,
        scope: r.scope,
        serviceId: r.serviceId,
        serviceName: r.serviceName,
      })),
    };
  });
};
