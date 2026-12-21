/**
 * N20 — the singleton settings keys are declared. The scan reads every
 * settings-helper call site (and every direct `eq(settings.key, …)`) in src,
 * resolves KEY-name constants through their own file or its imports, and
 * refuses a key the registry does not declare — and a declaration nothing in
 * src uses any more. The read path is proved on a real migrated SQLite: a
 * missing row is null, a valid row parses, a row that does not match its
 * shape reads as null and is logged once per key.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath, sep } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, type DB } from '@ninedeploy/db';

const { SINGLETON_SETTINGS, readSingletonSetting, resetSingletonWarningsForTests } = await import('../src/lib/singletonSettings.js');
const { setSetting, setSettingJson, setSettingString } = await import('../src/lib/settings.js');

// ── the scan ───────────────────────────────────────────────────────────────

const ROOT = fileURLToPath(new URL('../src', import.meta.url));
const HELPER = /\b(?:get|set)Setting(?:Json|String)?(?:<[^>]*>)?\s*\(|\breadSingletonSetting\s*\(/;
const CONST_DEF = /(?:export )?const ([A-Z][A-Z0-9_]*)(?::[^=\n]+)?\s*=\s*(?:'([a-z0-9_.:-]+)'|"([a-z0-9_.:-]+)")/g;
const LITERAL_KEY = /^[a-z0-9_.:-]+$/;

const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) files.push(p);
  }
};
walk(ROOT);

/** name → defining file → literal; a name defined in several files resolves through the importer. */
const globalConsts = new Map<string, Map<string, string>>();
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(CONST_DEF)) {
    if (!globalConsts.has(m[1]!)) globalConsts.set(m[1]!, new Map());
    globalConsts.get(m[1]!)!.set(f, m[2] ?? m[3]!);
  }
}
function importedLiterals(file: string): Map<string, string> {
  const text = readFileSync(file, 'utf8');
  const out = new Map<string, string>();
  for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*'([^']+)'/g)) {
    const names = m[1]!.split(',').map((x) => x.trim().split(/\s+as\s+/).pop()!.trim()).filter(Boolean);
    const rel = m[2]!.replace(/^\.\.\//, '').replace(/^\.\//, '').replace(/\.js$/, '.ts');
    const target = join(path.dirname(file), rel);
    for (const name of names) {
      const defs = globalConsts.get(name);
      if (defs && defs.size > 1) {
        const lit = defs.get(target) ?? defs.get(target.split(sep).join('/'));
        if (lit) out.set(name, lit);
      }
    }
  }
  return out;
}

/** Every resolved singleton key the source touches, with the files that touch it. */
function scannedKeys(): Map<string, Set<string>> {
  const byKey = new Map<string, Set<string>>();
  const note = (key: string, file: string) => {
    if (!byKey.has(key)) byKey.set(key, new Set());
    byKey.get(key)!.add(file.slice(ROOT.length + 1).split(sep).join('/'));
  };
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (!HELPER.test(text) && !/settings\.key\s*,/.test(text)) continue;
    const lines = text.split('\n');
    const imports = importedLiterals(file);
    const local = new Map<string, string>();
    for (const m of text.matchAll(CONST_DEF)) local.set(m[1]!, m[2] ?? m[3]!);
    const resolve = (name: string): string | null =>
      local.get(name) ?? (globalConsts.get(name)?.size === 1 ? [...globalConsts.get(name)!.values()][0]! : imports.get(name)) ?? null;
    for (let i = 0; i < lines.length; i++) {
      const m = HELPER.exec(lines[i]!);
      if (!m) continue;
      const first = lines[i]!.slice(m.index + m[0].length);
      const fc = first.indexOf(',');
      if (fc === -1) continue;
      const after = first.slice(fc + 1);
      const lit = /^\s*'([a-z0-9_.:-]+)'\s*[,)]/.exec(after);
      const name = /^\s*([A-Za-z_][A-Za-z0-9_.:]*)\s*[,)]/.exec(after);
      const key = lit?.[1] ?? (name ? resolve(name[1]!) : null);
      if (key) note(key, file);
    }
    for (const m of text.matchAll(/settings\.key\s*,\s*(?:'([a-z0-9_.:-]+)'|([A-Za-z_][A-Za-z0-9_.:]*))/g)) {
      const key = m[1] ?? resolve(m[2]!);
      if (key) note(key, file);
    }
  }
  return byKey;
}

describe('the registry declares what the source uses', () => {
  it('every resolved singleton key in src is declared, with title, schema and a secret flag', () => {
    const undeclared: string[] = [];
    for (const [key, sites] of scannedKeys()) {
      if (!LITERAL_KEY.test(key)) continue;
      if (!(key in SINGLETON_SETTINGS)) undeclared.push(`${key} (${[...sites].slice(0, 3).join(', ')})`);
    }
    expect(undeclared).toEqual([]);
  });

  it('every declaration is used in src, so the registry cannot drift from reality', () => {
    const used = new Set(scannedKeys().keys());
    const dead = Object.keys(SINGLETON_SETTINGS).filter((key) => !used.has(key));
    expect(dead).toEqual([]);
  });

  it('declares every key once, with a schema that parses and a title', () => {
    const keys = Object.keys(SINGLETON_SETTINGS);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      const def = SINGLETON_SETTINGS[key as keyof typeof SINGLETON_SETTINGS];
      expect(def.title.length).toBeGreaterThan(10);
      expect(typeof def.schema.safeParse).toBe('function');
      expect(typeof def.secret).toBe('boolean');
    }
  });

  it('every encrypted or token row is declared a secret', () => {
    for (const [key, def] of Object.entries(SINGLETON_SETTINGS)) {
      if (key.includes('encrypted') || key === 'agent_enrolment_token') expect(def.secret, key).toBe(true);
    }
  });
});

// ── the read path, on a real migrated SQLite ───────────────────────────────

let db: DB;
let close: () => void;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-singleton-settings-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  await created.ready;
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)) });
});

afterAll(() => {
  try {
    close();
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may hold the file a moment longer */
  }
});

describe('readSingletonSetting', () => {
  it('a missing row reads as null', async () => {
    expect(await readSingletonSetting(db, 'allow_registration')).toBeNull();
  });

  it('a row that matches its shape parses, typed', async () => {
    await setSetting(db, 'allow_registration', true);
    expect(await readSingletonSetting(db, 'allow_registration')).toBe(true);
    await setSettingString(db, 'templates_source', '/bundles/hub');
    expect(await readSingletonSetting(db, 'templates_source')).toBe('/bundles/hub');
    await setSettingJson(db, 'image_transfer_retention_days', 45);
    expect(await readSingletonSetting(db, 'image_transfer_retention_days')).toBe(45);
  });

  it('a row that does not match its shape reads as null and is logged once per key', async () => {
    resetSingletonWarningsForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await setSettingString(db, 'allow_registration', 'yes please');
      expect(await readSingletonSetting(db, 'allow_registration')).toBeNull();
      expect(await readSingletonSetting(db, 'allow_registration')).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('allow_registration');
    } finally {
      warn.mockRestore();
      resetSingletonWarningsForTests();
    }
  });
});

