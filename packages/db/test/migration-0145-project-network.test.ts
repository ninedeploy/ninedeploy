import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { expect, it } from 'vitest';
import { createDb, projects, runMigrations } from '../src/index.js';

it('F2504: projects from before keep the network named by slug; one made afterwards is named by id', async () => {
  const folder = fileURLToPath(new URL('../src/migrations', import.meta.url)), scratch = mkdtempSync(join(tmpdir(), 'nd-0145-'));
  const c = createDb({ url: 'file::memory:' }); await c.ready;
  try {
    cpSync(folder, scratch, { recursive: true }); const path = join(scratch, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(path, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex(entry => entry.tag === '0145_project_network_by_id'); expect(at).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, at); writeFileSync(path, JSON.stringify(journal));
    await migrate(c.db, { migrationsFolder: scratch });
    await c.client!.execute("INSERT INTO projects(id,name,slug,private_network) VALUES (5,'Shop','shop',1)");

    await migrate(c.db, { migrationsFolder: folder });
    await c.db.insert(projects).values({ name: 'New', slug: 'new' });

    // A journal that lost its last row replays the migration (src/migrate.ts); no project may change its network by it.
    await c.client!.execute('DELETE FROM __drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)');
    await runMigrations(c.db, folder);

    expect((await c.client!.execute('SELECT slug, private_network, network_by_id FROM projects ORDER BY id')).rows).toEqual([
      { slug: 'shop', private_network: 1, network_by_id: 0 },
      { slug: 'new', private_network: 0, network_by_id: 1 },
    ]);
  } finally { c.client?.close(); rmSync(scratch, { recursive: true, force: true }); }
});
