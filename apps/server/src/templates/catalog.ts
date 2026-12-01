/**
 * The installable template catalog: curated registry + community imports.
 *
 * r330: `GET /templates` merged community contributions (G-13) into the Hub
 * list, but the detail route, the prepare/deploy route and the worker's
 * dependency reconcile looked up `getTemplates()` alone — a community entry
 * showed in the Hub, then 404'd the moment it was opened or deployed. Every
 * id lookup now goes through this one merge so the list and the lookups
 * cannot disagree again.
 *
 * Precedence is the list's rule: a community entry whose `id` collides with
 * a curated one is dropped (the curated entry wins), so an imported file can
 * never shadow a shipped template.
 */
import type { DB } from '@ninedeploy/db';
import { listCommunityTemplates } from '../lib/communityTemplates.js';
import { getTemplates, type Template } from './registry.js';
import { canonicalTemplateId } from './ids.js';

export async function getCatalogTemplates(db: DB | null): Promise<Template[]> {
  const curated = await getTemplates(db);
  // Compared under the ids of today: a community file that still carries an old id (templates/ids.ts) does not list a shipped template a second time.
  const curatedIds = new Set(curated.map((t) => canonicalTemplateId(t.id)));
  const community = (await listCommunityTemplates()).entries
    .filter((e) => !curatedIds.has(canonicalTemplateId(e.id)))
    .map((e) => e.template);
  return [...curated, ...community];
}

/**
 * The template `id` names, under its id of today: an id a template was
 * renamed from finds it too (templates/ids.ts), so a bookmark, an old CLI
 * script and a service row written before the rename keep working. A source
 * that still lists the template under the old id (a remote bundle built
 * before the rename, `templates_source`) is asked as it is listed: the old
 * id finds it there, where the new one would not.
 */
export async function findCatalogTemplate(db: DB | null, id: string): Promise<Template | undefined> {
  const canonical = canonicalTemplateId(id);
  const all = await getCatalogTemplates(db);
  return all.find((t) => t.id === canonical) ?? (canonical === id ? undefined : all.find((t) => t.id === id));
}
