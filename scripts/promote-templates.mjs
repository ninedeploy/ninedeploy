#!/usr/bin/env node
/**
 * Promote runtime-verified mirror templates into the bundled registry.
 *
 *   node scripts/promote-templates.mjs \
 *     --mirror=templates-mirror.json   (buildTemplateMirror.ts output)
 *     --results=smoke-results.json     (smoke-template-runtime.mjs --out=…)
 *     [--date=2026-10-10]              (verifiedAt; default: today)
 *     [--dry-run]
 *
 * Only entries that passed the smoke are added, each marked runtimeVerified
 * with the date of the run. An id the registry already has is never replaced:
 * a deployed service keeps pointing at the definition it was created from,
 * and changing one is a deliberate edit, not a bulk promotion.
 */
import { readFile, writeFile } from 'node:fs/promises';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const mirrorFile = opt('mirror', null);
const resultsFile = opt('results', null);
const date = opt('date', new Date().toISOString().slice(0, 10));
const dryRun = args.includes('--dry-run');
if (!mirrorFile || !resultsFile || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  process.stderr.write('Usage: node scripts/promote-templates.mjs --mirror=bundle.json --results=results.json [--date=YYYY-MM-DD] [--dry-run]\n');
  process.exit(2);
}

const registryUrl = new URL('../apps/server/src/templates/registry.json', import.meta.url);
const rawRegistry = await readFile(registryUrl, 'utf8');
const crlf = rawRegistry.includes('\r\n');
const registry = JSON.parse(rawRegistry);
const mirror = JSON.parse(await readFile(mirrorFile, 'utf8'));
const results = JSON.parse(await readFile(resultsFile, 'utf8'));

const smokeEnv = JSON.parse(await readFile(new URL('./template-smoke-env.json', import.meta.url), 'utf8'));
// An id a template was renamed from (A8: the ids that named the catalog they came from) names the same template: an older bundle, an older results file or an older env entry is read under today's ids (apps/server/src/templates/renames.json).
const RENAMES = JSON.parse(await readFile(new URL('../apps/server/src/templates/renames.json', import.meta.url), 'utf8'));
const canonical = (id) => RENAMES[id] ?? id;
const mirrorById = new Map(mirror.templates.map((t) => [canonical(t.id), t]));
const known = new Set(registry.templates.map((t) => t.id));
const added = [];
const skipped = [];
for (const result of results.results) {
  if (!result.ok) continue;
  const id = canonical(result.id);
  const found = mirrorById.get(id);
  const template = found ? { ...found, id } : undefined;
  if (!template) {
    skipped.push(`${result.id} (not in the mirror bundle)`);
    continue;
  }
  if (known.has(template.id)) {
    skipped.push(`${result.id} (already in the registry)`);
    continue;
  }
  const { requires, ...rest } = template;
  // Values the smoke had to pin ship as the template's env defaults.
  const pinned = Object.entries(smokeEnv[canonical(template.id)] ?? {}).filter(([key]) => !(rest.env ?? []).some((e) => e.key === key));
  if (pinned.length > 0) rest.env = [...(rest.env ?? []), ...pinned.map(([key, value]) => ({ key, value, secret: false }))];
  // Compose stacks are operator-only already; the Hub says what reaches the host.
  const content = template.composeContent ?? '';
  const hostAccess = [
    /docker\.sock/.test(content) && 'the Docker socket',
    /^\s*privileged:\s*true/m.test(content) && 'privileged mode',
    /^\s*pid:\s*["']?host/m.test(content) && 'the host PID namespace',
  ].filter(Boolean);
  const note = hostAccess.length > 0 ? ` · uses ${hostAccess.join(', ')}` : '';
  registry.templates.push({
    ...rest,
    ...(requires ? { requires: `${requires.replace(/\s*·\s*not runtime-verified/, '')}${note}` } : {}),
    runtimeVerified: true,
    verifiedAt: date,
  });
  known.add(template.id);
  added.push(template.id);
}

process.stdout.write(`${added.length} added, ${skipped.length} skipped, registry now ${registry.templates.length}\n`);
for (const line of skipped) process.stdout.write(`  skipped ${line}\n`);
if (dryRun || added.length === 0) process.exit(0);

registry.updated = date;
const body = `${JSON.stringify(registry, null, 2)}\n`;
await writeFile(registryUrl, crlf ? body.replace(/\n/g, '\r\n') : body);
process.stdout.write('registry.json written\n');
