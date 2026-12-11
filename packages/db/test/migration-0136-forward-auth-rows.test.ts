import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { expect, it } from 'vitest';
import { createDb } from '../src/index.js';

it('drops the forward_auth: rows an earlier release kept, and only those', async () => {
  const folder = fileURLToPath(new URL('../src/migrations', import.meta.url)), scratch = mkdtempSync(join(tmpdir(), 'nd-0136-'));
  const c = createDb({ url: 'file::memory:' }); await c.ready;
  try {
    // The database 0135 leaves behind: the column holds the value AND the row is still there.
    cpSync(folder, scratch, { recursive: true }); const path = join(scratch, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(path, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex(entry => entry.tag === '0136_drop_forward_auth_rows'); expect(at).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, at); writeFileSync(path, JSON.stringify(journal));
    await migrate(c.db, { migrationsFolder: scratch });
    await c.client!.execute("INSERT INTO services(id,name,slug) VALUES (5,'grafana','grafana')");
    await c.client!.execute("INSERT INTO domains(id,service_id,hostname,status,forward_auth) VALUES (11,5,'grafana.example.com','active','{\"minRole\":\"admin\"}')");
    await c.client!.execute("INSERT INTO settings(key,value,updated_at) VALUES ('forward_auth:11','{\"minRole\":\"admin\"}',0)");
    await c.client!.execute("INSERT INTO settings(key,value,updated_at) VALUES ('forward_auth:404','{\"minRole\":\"viewer\"}',0)");
    await c.client!.execute("INSERT INTO settings(key,value,updated_at) VALUES ('compose_route:11','{\"service\":\"web\",\"port\":80}',0)");
    await c.client!.execute("INSERT INTO settings(key,value,updated_at) VALUES ('forward_auth_extra','{}',0)");

    await migrate(c.db, { migrationsFolder: folder });

    expect((await c.client!.execute("SELECT key FROM settings WHERE key LIKE 'forward_auth:%'")).rows).toEqual([]);
    // The column keeps what 0135 put there, and every other row stays.
    expect((await c.client!.execute('SELECT forward_auth FROM domains WHERE id=11')).rows).toEqual([{ forward_auth: '{"minRole":"admin"}' }]);
    expect((await c.client!.execute("SELECT key FROM settings ORDER BY key")).rows).toEqual([{ key: 'compose_route:11' }, { key: 'forward_auth_extra' }]);
  } finally { c.client?.close(); rmSync(scratch, { recursive: true, force: true }); }
});
