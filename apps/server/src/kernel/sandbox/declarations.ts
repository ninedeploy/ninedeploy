import type { ConfigDefinition, MenuItemDefinition } from '../types.js';

/**
 * What a sandbox plugin declares about itself is whatever its code returned.
 * The panel draws it, so each field is taken only if it is of the kind the
 * panel expects: a label that is an object would break the page that lists it.
 */
type Raw = Record<string, unknown>;

const CONFIG_TYPES: ReadonlySet<unknown> = new Set(['string', 'number', 'boolean', 'enum', 'json']);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const texts = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((i): i is string => typeof i === 'string') : undefined);
/** Copies `raw` with each named field replaced by its checked value, or dropped. */
function checked<T>(raw: Raw, fields: Raw): T {
  const out: Raw = { ...raw, ...fields };
  for (const key of Object.keys(fields)) if (fields[key] === undefined) delete out[key];
  return out as T;
}

export function configDeclaration(raw: Raw & { key: string }): ConfigDefinition {
  return checked<ConfigDefinition>(raw, {
    type: CONFIG_TYPES.has(raw['type']) ? raw['type'] : 'string',
    // Anything truthy hides the value: the mistake must not be to show a secret.
    isSecret: Boolean(raw['isSecret']),
    label: text(raw['label']) || raw.key,
    description: text(raw['description']),
    category: text(raw['category']),
    tags: texts(raw['tags']),
    options: texts(raw['options']),
  });
}

/** A menu item, or null when its route leads nowhere a menu may lead. */
export function menuDeclaration(raw: Raw & { id: string; route: string }): MenuItemDefinition | null {
  if (!/^(\/(?!\/)|https?:\/\/)/i.test(raw.route)) return null;
  const badge = raw['badge'] as Raw | null | undefined;
  const props = raw['props'];
  return checked<MenuItemDefinition>(raw, {
    label: text(raw['label']) || raw.id,
    icon: text(raw['icon']),
    order: Number.isFinite(raw['order']) ? raw['order'] : undefined,
    title: text(raw['title']),
    description: text(raw['description']),
    component: text(raw['component']),
    props: props && typeof props === 'object' && !Array.isArray(props) ? props : undefined,
    badge: typeof badge?.['text'] === 'string' ? { text: badge['text'], variant: text(badge['variant']) } : undefined,
  });
}
