import { describe, expect, it, vi } from 'vitest';
import bundledRegistry from '../../src/templates/registry.json' with { type: 'json' };
import renames from '../../src/templates/renames.json' with { type: 'json' };
import { canonicalTemplateId, formerTemplateId, isRenamedTemplateId, mirrorTemplateId, TEMPLATE_RENAMES } from '../../src/templates/ids.js';
import { parseBundle } from '../../src/templates/registry.js';
import { findCatalogTemplate } from '../../src/templates/catalog.js';

/**
 * A8: the templates converted from the two community catalogs are no longer
 * named after them, and every id that was shipped still finds its template.
 * The mapping (templates/renames.json) is the contract: the registry, the
 * lookups and the converters are checked against it here.
 */
const community = vi.hoisted(() => ({ listCommunityTemplates: vi.fn(async () => ({ entries: [] })) }));
vi.mock('../../src/lib/communityTemplates.js', () => community);

describe('template ids and the ones they replace (A8)', () => {
  const templates = parseBundle(bundledRegistry);
  const ids = new Set(templates.map((t) => t.id));

  it('no template is named after the catalog it was converted from', () => {
    expect(templates.length).toBeGreaterThan(300);
    for (const id of ids) expect(id, id).not.toMatch(/^(coolify|dokploy)-/);
  });

  it('every old id names one template of today, and no two name the same', () => {
    expect(Object.keys(TEMPLATE_RENAMES).length).toBeGreaterThanOrEqual(190);
    expect(TEMPLATE_RENAMES).toEqual(renames);
    const targets = new Set<string>();
    for (const [oldId, id] of Object.entries(TEMPLATE_RENAMES)) {
      expect(oldId, id).toMatch(/^(coolify|dokploy)-[a-z0-9][a-z0-9-]*$/);
      expect(ids.has(id), `${oldId} → ${id} is not in the registry`).toBe(true);
      expect(targets.has(id), `${id} is the target of two old ids`).toBe(false);
      targets.add(id);
      expect(canonicalTemplateId(oldId), oldId).toBe(id);
      expect(formerTemplateId(id), id).toBe(oldId);
      expect(isRenamedTemplateId(id), id).toBe(true);
    }
    // The whole of the rename of 2026-12-02; it changes only by a deliberate edit (a converted entry withdrawn).
    expect(Object.keys(TEMPLATE_RENAMES).length).toBe(192);
  });

  it('a native id, and anything else, is its own canonical id', () => {
    expect(canonicalTemplateId('n8n')).toBe('n8n');
    expect(formerTemplateId('n8n')).toBeNull();
    expect(isRenamedTemplateId('n8n')).toBe(false);
    expect(canonicalTemplateId('never-shipped')).toBe('never-shipped');
    expect(formerTemplateId('coolify-apprise-api')).toBeNull();
  });

  it('a base taken twice has a name that says what sets it apart', () => {
    expect(TEMPLATE_RENAMES).toMatchObject({
      'dokploy-meilisearch': 'meilisearch-stack',
      'dokploy-typesense': 'typesense-stack',
      'coolify-kimai': 'kimai-with-mysql',
      'dokploy-kimai': 'kimai-with-mariadb',
      'coolify-9router': '9router',
      'dokploy-9router': '9router-with-headroom',
      'coolify-miniflux': 'miniflux',
      'dokploy-miniflux': 'miniflux-alt',
    });
    // The plain names beside them are the native templates, untouched.
    for (const id of ['meilisearch', 'typesense', 'umami', 'umami-stack']) expect(ids.has(id), id).toBe(true);
  });

  it('a lookup by an old id finds the template, and by an id that never existed finds nothing', async () => {
    expect((await findCatalogTemplate(null, 'coolify-apprise-api'))?.id).toBe('apprise-api');
    expect(await findCatalogTemplate(null, 'dokploy-meilisearch')).toMatchObject({ id: 'meilisearch-stack', composeContent: expect.any(String) });
    expect(await findCatalogTemplate(null, 'coolify-portainer')).toBeUndefined();
    expect(await findCatalogTemplate(null, 'apprise-api')).toMatchObject({ id: 'apprise-api' });
  });

  it('the converters name what they convert as the registry has it, and an app the registry lacks by its own name', () => {
    expect(mirrorTemplateId('coolify', 'kimai')).toBe('kimai-with-mysql');
    expect(mirrorTemplateId('dokploy', 'kimai')).toBe('kimai-with-mariadb');
    expect(mirrorTemplateId('dokploy', 'meilisearch')).toBe('meilisearch-stack');
    expect(mirrorTemplateId('coolify', 'umami')).toBe('umami');
    expect(mirrorTemplateId('dokploy', 'never-converted')).toBe('never-converted');
  });
});
