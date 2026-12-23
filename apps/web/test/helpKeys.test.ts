import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELP_TOPICS } from '../src/help/content.js';
import { DATABASE_TAB_IDS, HELP_ROUTE_TABLE, helpKeyForLocation, SERVICE_TAB_IDS, SETTINGS_SECTION_IDS } from '../src/help/keys.js';
import { MISC_TOPICS } from '../src/help/topics/misc.js';
import { DEPLOY_TOPICS } from '../src/help/topics/deploy.js';
import { SERVICE_TAB_TOPICS } from '../src/help/topics/serviceTabs.js';
import { ORGANIZE_TOPICS } from '../src/help/topics/organize.js';
import { DATA_TOPICS } from '../src/help/topics/data.js';
import { DATABASE_TAB_TOPICS } from '../src/help/topics/databaseTabs.js';
import { NETWORK_TOPICS } from '../src/help/topics/network.js';
import { SYSTEM_TOPICS } from '../src/help/topics/system.js';
import { SETTINGS_TAB_TOPICS } from '../src/help/topics/settingsTabs.js';
import { OPERATIONS_TOPICS } from '../src/help/topics/operations.js';
import { MULTI_NODE_TOPICS } from '../src/help/topics/multiNode.js';

const GROUPS = [
  MISC_TOPICS, DEPLOY_TOPICS, SERVICE_TAB_TOPICS, ORGANIZE_TOPICS, DATA_TOPICS,
  DATABASE_TAB_TOPICS, NETWORK_TOPICS, SYSTEM_TOPICS, SETTINGS_TAB_TOPICS, OPERATIONS_TOPICS, MULTI_NODE_TOPICS,
];

describe('helpKeys', () => {
  it('maps every documented route shape to its expected topic', () => {
    for (const entry of HELP_ROUTE_TABLE) {
      const label = `${entry.path}${entry.search ?? ''}`;
      expect(helpKeyForLocation(entry.path, entry.search ?? ''), label).toBe(entry.key);
    }
  });

  it('every page inside the panel has help of its own, not the general topic', () => {
    // Read from the router itself, so a page added there without a topic fails here.
    const app = readFileSync(join(import.meta.dirname, '../src/App.tsx'), 'utf8');
    const start = app.indexOf('<Route index');
    expect(start).toBeGreaterThan(0);
    const paths = [...app.slice(start).matchAll(/<Route path="([^"]+)"/g)].map((m) => m[1]!).filter((p) => p !== '*');
    expect(paths.length).toBeGreaterThan(30);
    const without = paths.map((p) => `/${p.replace(/:\w+/g, '7')}`).filter((p) => helpKeyForLocation(p, '') === 'general');
    expect(without).toEqual([]);
  });

  it('knows every tab and section the pages have', () => {
    const idsIn = (file: string, from: string) => {
      const source = readFileSync(join(import.meta.dirname, '../src/routes', file), 'utf8');
      const start = source.indexOf(from);
      expect(start, `${from} in ${file}`).toBeGreaterThan(0);
      return [...source.slice(start, source.indexOf('\n];', start)).matchAll(/\{ id: '([a-z-]+)', label: msg\('[^']*'\)/g)].map((m) => m[1]!);
    };
    expect([...SERVICE_TAB_IDS].sort()).toEqual(idsIn('service/index.tsx', 'const SERVICE_TABS').sort());
    expect([...SETTINGS_SECTION_IDS].sort()).toEqual(idsIn('settings/index.tsx', 'const SETTING_GROUPS').sort());
    expect([...DATABASE_TAB_IDS].sort()).toEqual(idsIn('DatabaseDetail.tsx', "label: msg('Overview')").concat('overview').sort());
  });

  it('resolves every expected topic to a topic that actually exists', () => {
    for (const entry of HELP_ROUTE_TABLE) {
      expect(HELP_TOPICS[entry.key], entry.key).toBeDefined();
    }
  });

  it('covers every service and database tab id and every settings section', () => {
    // Redundant with the generated table entries above, but phrased so a
    // failure names the missing page group directly.
    const keys = new Set(HELP_ROUTE_TABLE.map((e) => e.key));
    for (const group of ['service', 'database']) {
      const tabs = HELP_ROUTE_TABLE.filter((e) => e.key.startsWith(`${group}.`));
      expect(tabs.length, group).toBeGreaterThan(5);
      for (const entry of tabs) expect(keys.has(entry.key), entry.key).toBe(true);
    }
    // settings.account appears both as the fallback entry and in the generated
    // section list — count unique keys. Twenty: one per section of the Settings
    // page, CI runners included (A3: it used to show the Account topic).
    const settingsKeys = new Set(
      HELP_ROUTE_TABLE.filter((e) => e.key.startsWith('settings.')).map((e) => e.key),
    );
    expect(settingsKeys.size).toBe(20);
  });

  it('A3: the CI runners section has a topic of its own', () => {
    expect(helpKeyForLocation('/settings', '?section=ci-runners')).toBe('settings.ci-runners');
    expect(HELP_TOPICS['settings.ci-runners']?.title).toBe('Settings · CI runners');
  });

  it('r343: resolves the Settings AI section and the service Compose tab to their own topics', () => {
    expect(helpKeyForLocation('/settings', '?section=ai')).toBe('settings.ai');
    expect(helpKeyForLocation('/services/3', '?tab=compose')).toBe('service.compose');
  });

  it('0.15: the terminal sessions page has its own topic, and the new topics are linked', () => {
    expect(helpKeyForLocation('/terminals', '')).toBe('terminals');
    const linked = new Set(Object.values(HELP_TOPICS).flatMap((t) => (t.related ?? []).map((r) => r.helpId)));
    for (const id of ['terminals', 'traffic-analytics', 'access-grants']) expect(linked.has(id), id).toBe(true);
  });

  it('multi-node: Settings → Swarm has its own topic, and every multi-node topic is linked from a page topic', () => {
    expect(helpKeyForLocation('/settings', '?section=swarm')).toBe('settings.swarm');
    const linked = new Set(Object.values(HELP_TOPICS).flatMap((t) => (t.related ?? []).map((r) => r.helpId)));
    for (const id of Object.keys(MULTI_NODE_TOPICS)) expect(linked.has(id), id).toBe(true);
  });

  it('falls back to the general topic for unknown routes', () => {
    expect(helpKeyForLocation('/nope', '')).toBe('general');
    expect(helpKeyForLocation('/servicesfootwo', '')).toBe('general');
  });

  it('degrades to general when a resolved topic is missing from HELP_TOPICS', () => {
    // The resolver's last-resort guard for a route table entry that outlives
    // its topic — simulate by temporarily removing one.
    const saved = HELP_TOPICS['dashboard'];
    delete HELP_TOPICS['dashboard'];
    try {
      expect(helpKeyForLocation('/dashboard', '')).toBe('general');
    } finally {
      HELP_TOPICS['dashboard'] = saved!;
    }
  });

  it('falls back to the landing topic for unknown tab/section params', () => {
    expect(helpKeyForLocation('/services/1', '?tab=bogus')).toBe('service.overview');
    expect(helpKeyForLocation('/databases/1', '?tab=bogus')).toBe('database.overview');
    expect(helpKeyForLocation('/settings', '?section=bogus')).toBe('settings.account');
    expect(helpKeyForLocation('/services/1', '')).toBe('service.overview');
  });

  it('merges all topic groups without silently overwriting ids', () => {
    const total = GROUPS.reduce((n, g) => n + Object.keys(g).length, 0);
    expect(Object.keys(HELP_TOPICS).length).toBe(total);
  });

  it('only contains well-formed topics with resolvable related links', () => {
    for (const [id, topic] of Object.entries(HELP_TOPICS)) {
      expect(topic.title, id).toBeTruthy();
      expect(topic.summary, id).toBeTruthy();
      expect(topic.sections.length, id).toBeGreaterThan(0);
      for (const section of topic.sections) {
        expect(section.heading, id).toBeTruthy();
      }
      for (const link of topic.related ?? []) {
        expect(HELP_TOPICS[link.helpId], `${id} -> ${link.helpId}`).toBeDefined();
      }
    }
  });
});
