/**
 * Template ids, and the ones they replace.
 *
 * A8: the templates converted from the two community catalogs used to be
 * named after them (`coolify-*`, `dokploy-*`), and an id is public: in the
 * Hub's routes, in the CLI, on a service's row and in the evidence of a smoke
 * run. They are named for what they are now (`apprise-api`, `meilisearch-stack`),
 * and every id that was ever shipped still finds its template: the mapping is
 * `templates/renames.json` (the old id → the new one; the record of where each
 * converted entry came from, too), and every lookup by an id goes through
 * {@link canonicalTemplateId} first. An old id answers with the template's
 * new `id`: that is the redirect.
 *
 * A leaf: the registry, the catalog, the converters and the tests import it,
 * and it imports nothing. `scripts/promote-templates.mjs` reads the JSON itself.
 */
import renames from './renames.json' with { type: 'json' };

/** Every id a template had before it was renamed, by that old id. */
export const TEMPLATE_RENAMES: Readonly<Record<string, string>> = renames;

const TO_NEW = new Map(Object.entries(renames));
const TO_OLD = new Map([...TO_NEW].map(([oldId, id]) => [id, oldId]));

/** The id a template is listed under today, whatever id the caller has: an old bookmark, an old CLI script, a service row written before the rename. */
export const canonicalTemplateId = (id: string): string => TO_NEW.get(id) ?? id;

/** The id this template had before it was renamed; null for one that never had another. */
export const formerTemplateId = (id: string): string | null => TO_OLD.get(id) ?? null;

/** Whether `id` is one a template was renamed to (as opposed to a native id it always had). */
export const isRenamedTemplateId = (id: string): boolean => TO_OLD.has(id);

/** The two catalogs the converters read (`templates/mirror.ts`, `templates/dokployMirror.ts`). */
export type TemplateMirror = 'coolify' | 'dokploy';

/**
 * The id a converted entry gets: the catalog's own name for the app, without
 * the catalog's name in front of it; a base that another template has
 * already taken keeps the name chosen for it when the ids were renamed
 * (docs/TEMPLATE_MIRRORS.md, "Template ids"), so a bundle built again from
 * the same catalog carries the ids the registry has.
 */
export function mirrorTemplateId(mirror: TemplateMirror, base: string): string {
  return TO_NEW.get(`${mirror}-${base}`) ?? base;
}
