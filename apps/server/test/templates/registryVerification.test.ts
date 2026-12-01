import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { template as templateSchema } from '@ninedeploy/schemas';
import bundledRegistry from '../../src/templates/registry.json' with { type: 'json' };
import { parseBundle } from '../../src/templates/registry.js';
import { canonicalTemplateId, formerTemplateId } from '../../src/templates/ids.js';
import { scanRequiredPlaceholders } from '../../src/engine/magicVars.js';
import yaml from 'js-yaml';
import { hostBindRefusal } from '../../src/templates/dokployMirror.js';

describe('bundled Hub template contract', () => {
  const templates = parseBundle(bundledRegistry);

  it('has a versioned, unique, schema-valid curated catalog', () => {
    expect(bundledRegistry.version).toBeGreaterThanOrEqual(2);
    expect(templates.length).toBeGreaterThan(50);
    expect(new Set(templates.map((template) => template.id)).size).toBe(templates.length);
    for (const template of templates) expect(templateSchema.safeParse(template).success).toBe(true);
  });

  it('uses valid ports, image references, env names and persistent paths', () => {
    const image = /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9._/-]+(?::[A-Za-z0-9._-]+)?$/;
    const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
    for (const template of templates) {
      expect(template.port, template.id).toBeGreaterThanOrEqual(1);
      expect(template.port, template.id).toBeLessThanOrEqual(65535);
      expect(template.image, template.id).toMatch(image);
      if (template.volumeMount) expect(template.volumeMount, template.id).toMatch(/^\//);
      for (const entry of template.env ?? []) expect(entry.key, template.id).toMatch(envName);
      for (const key of Object.keys(template.databaseEnv ?? {})) expect(key, template.id).toMatch(envName);
    }
  });

  it('defines explicit application env mappings for every managed database template', () => {
    const databaseTemplates = templates.filter((template) => template.dbEngine);
    expect(databaseTemplates.map((template) => template.id).sort()).toEqual([
      'bookstack', 'directus', 'fider', 'ghost', 'hasura', 'komga', 'limesurvey', 'matomo',
      'speedtest-tracker', 'umami', 'vikunja', 'wekan', 'wordpress', 'yourls',
    ]);
    for (const template of databaseTemplates) {
      expect(Object.keys(template.databaseEnv ?? {}).length, template.id).toBeGreaterThan(0);
    }

    expect(templates.find((template) => template.id === 'wordpress')?.databaseEnv).toEqual({
      // 'host' (internal bridge alias), NOT 'hostPort': WordPress writes
      // DB_HOST into wp-config.php INSIDE its persistent volume on first boot
      // and never rewrites it — the mapping must resolve to something that
      // stays valid across database container recreation.
      WORDPRESS_DB_HOST: 'host',
      WORDPRESS_DB_USER: 'username',
      WORDPRESS_DB_PASSWORD: 'password',
      WORDPRESS_DB_NAME: 'database',
    });
    expect(templates.find((template) => template.id === 'ghost')).toMatchObject({
      dbEngine: 'mysql',
      databaseEnv: {
        database__connection__host: 'host',
        database__connection__port: 'port',
        database__connection__user: 'username',
        database__connection__password: 'password',
        database__connection__database: 'database',
      },
    });
  });

  it('does not advertise known multi-container components as one-click services', () => {
    // One container each: a compose stack of the same app, converted from a community catalog, is another template (and `affine` is one now that no id names its catalog).
    const ids = new Set(templates.filter((template) => !template.composeContent).map((template) => template.id));
    for (const unsupported of [
      'affine', 'appwrite', 'authentik', 'dify', 'discourse', 'immich',
      'langfuse', 'mastodon', 'plane', 'posthog', 'signoz', 'strapi', 'taiga', 'zulip',
    ]) expect(ids.has(unsupported), unsupported).toBe(false);
  });

  it('pins corrected upstream image names and runnable commands', () => {
    const byId = new Map(templates.map((template) => [template.id, template]));
    expect(byId.get('memos')?.image).toBe('neosmemo/memos:stable');
    expect(byId.get('forgejo')?.image).toBe('codeberg.org/forgejo/forgejo:16');
    expect(byId.get('kavita')?.image).toBe('jvmilazz0/kavita:latest');
    expect(byId.get('minio')?.cmd).toEqual(['server', '/data', '--console-address', ':9001']);
  });

  it('resolves in-file defaulted placeholders consistently across every compose stack', () => {
    for (const template of templates.filter((candidate) => candidate.composeContent)) {
      const content = template.composeContent!;
      const defaulted = new Set([...content.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):-/g)].map((m) => m[1]!));
      // The resolver exports defaultless placeholders as '' — a stack that also
      // carries a ${NAME:-default} form of the SAME variable gets two different
      // values in one deploy: '' for the bare ref, the default for the other.
      // Deployment #91: umami-stack pointed DATABASE_URL at `$POSTGRES_DB`
      // (→ '') while postgres provisioned `umami`, so umami connected to a
      // nonexistent database and crash-looped against a healthy postgres.
      for (const name of scanRequiredPlaceholders(content)) {
        expect(defaulted.has(name), `${template.id} references $${name} both bare and as a defaulted \${${name}:-…}`).toBe(false);
      }
      if (template.id === 'umami-stack') {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: compose interpolation is the literal under test
        expect(content).toContain('@postgresql:5432/${POSTGRES_DB:-umami}');
      }
    }
  });

  it('no Dokploy entry mounts a host path or a path outside its stack (security review)', () => {
    // The Dokploy entries are told by the id each had before the rename (templates/ids.ts): no id names its catalog any more.
    const converted = templates.filter((x) => formerTemplateId(x.id)?.startsWith('dokploy-') && x.composeContent);
    expect(converted.length).toBeGreaterThanOrEqual(15);
    for (const t of converted) {
      expect(hostBindRefusal(yaml.load(t.composeContent!) as Parameters<typeof hostBindRefusal>[0]), t.id).toBeNull();
    }
  });

  it('says how every template that reaches the host Docker behaves before it is set up (security review)', () => {
    // Docker access is host root, so a stack that is open to its first
    // visitor must warn about it in the wizard. Only a stack whose login
    // comes from a generated value may stay unmarked, and it is named here.
    const closed = new Map([
      ['wud', 'WUD_AUTH_ADMIN_USER/PASSWORD set the only login'],
      ['autobase', 'its console and API need PG_CONSOLE_AUTHORIZATION_TOKEN, a generated value'],
    ]);
    const hostDocker = templates.filter((t) => t.dockerSocket || /docker\.sock|privileged:\s*true|pid:\s*["']?host/.test(t.composeContent ?? ''));
    expect(hostDocker.length).toBeGreaterThan(4);
    for (const t of hostDocker) {
      if (closed.has(t.id)) expect(t.openFirstRun, t.id).toBeUndefined();
      else if (t.dockerSocket || /docker\.sock/.test(t.composeContent ?? '')) expect(t.openFirstRun, t.id).toBeDefined();
    }
    // Withdrawn 2026-11-01: host Docker and open to their first visitor
    // (runtime-verify-2026-10-10.json records why). Under either name: they were gone before the ids were renamed, so they never got a new one.
    const ids = new Set(templates.map((t) => t.id));
    for (const id of ['coolify-portainer', 'portainer', 'coolify-authentik', 'authentik', 'coolify-glances', 'glances']) expect(ids.has(id), id).toBe(false);
    expect(templates.find((t) => t.id === 'portainer-ce')?.openFirstRun).toBe('first-visitor-admin');
    expect(templates.find((t) => t.id === 'dozzle')?.openFirstRun).toBe('no-auth');
  });

  it('advertises only templates that passed an isolated runtime smoke test', () => {
    // The verified set is DERIVED from the committed smoke-run evidence, not
    // hand-pinned: the next `smoke-template-runtime` run refreshes the JSON
    // and this contract follows it automatically. The evidence lives with the
    // test fixtures (74d6eab removed it from the repo root, which left this
    // contract reading a file that no longer existed).
    // One file per smoke campaign; the verified set is their union. The evidence is as written on its day: an id a template
    // was renamed from (A8) is read under the template's id of today.
    const fixtures = new URL('../fixtures/', import.meta.url);
    const okIds = new Set<string>();
    for (const file of readdirSync(fixtures).filter((name) => /^runtime-verify-.*\.json$/.test(name))) {
      const run = JSON.parse(readFileSync(new URL(file, fixtures), 'utf8')) as { results: Array<{ id: string; ok: boolean }> };
      for (const r of run.results) if (r.ok) okIds.add(canonicalTemplateId(r.id));
    }
    const verifiedIds = new Set(templates.filter((t) => t.runtimeVerified).map((t) => t.id));
    // Every smoke-verified template is advertised…
    for (const id of okIds) expect(verifiedIds.has(id), id).toBe(true);
    // …and nothing else claims verification (no exceptions — a compose-only
    // template passing an interpolation test is still not runtime-verified).
    const unexpected = [...verifiedIds].filter((id) => !okIds.has(id));
    expect(unexpected).toEqual([]);
    for (const template of templates.filter((candidate) => candidate.runtimeVerified)) {
      expect(template.verifiedAt, template.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
