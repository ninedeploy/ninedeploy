// N20: regenerate the key table of docs/SETTINGS_KEYS.md from the registry —
// the document cannot drift from the declarations. Run with tsx from
// apps/server: `node_modules/.bin/tsx scripts/genSettingsKeysDoc.mts`.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SINGLETON_SETTINGS } from '../src/lib/singletonSettings.js';

const DOC = fileURLToPath(new URL('../../../docs/SETTINGS_KEYS.md', import.meta.url));
const BEGIN = ['<!-- generated: keys -->', ''].join('\n');
const END = ['', '<!-- /generated: keys -->'].join('\n');

const rows = Object.entries(SINGLETON_SETTINGS).map(([key, def]) => `| \`${key}\` | ${def.title} | ${def.secret ? 'yes' : 'no'} |`);
const table = [...['| Key | What it stores | Secret |', '|---|---|---|'], ...rows].join('\n');

const before = readFileSync(DOC, 'utf8');
const at = before.indexOf(BEGIN);
const end = before.indexOf(END);
if (at === -1 || end === -1) throw new Error('generated markers missing in the document');
writeFileSync(DOC, before.slice(0, at + BEGIN.length) + table + '\n' + before.slice(end));
console.log('keys written:', rows.length);
