/**
 * S5 (0135): panel sign-in is `domains.forward_auth`, a real column on the
 * owner row, instead of the `forward_auth:<domainId>` settings row. The row is
 * still read as a fallback for one release, and an upgrade carries it onto the
 * domain it names.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { createDb, domains, runMigrations, services, settings, type DB } from '@ninedeploy/db';
import { forwardAuthDomains, forwardAuthState, setForwardAuth, storedForwardAuth } from '../src/lib/forwardAuth.js';
import { MIGRATIONS_FOLDER, migrationsThrough } from './fixtures/migrationsThrough.js';

async function seed(db: DB): Promise<void> {
  await db.insert(services).values({ id: 5, name: 'grafana', slug: 'grafana' });
  await db.insert(domains).values({ id: 11, serviceId: 5, hostname: 'grafana.example.com', status: 'active' });
}

describe('panel sign-in on the domain row (S5)', () => {
  it('carries a pre-0135 row onto its domain, and leaves an orphan row as the fallback', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'nd-0135-'));
    const { db, client } = createDb({ url: ':memory:' });
    try {
      // The database a release before 0135 leaves behind.
      await migrate(db, { migrationsFolder: migrationsThrough('0134_standby_sync', scratch) });
      await client!.execute(`INSERT INTO services (id, name, slug) VALUES (5, 'grafana', 'grafana')`);
      await client!.execute(`INSERT INTO domains (id, service_id, hostname, status) VALUES (11, 5, 'grafana.example.com', 'active')`);
      await client!.execute(`INSERT INTO settings (key, value, updated_at) VALUES ('forward_auth:11', '{"minRole":"admin"}', 0)`);
      await client!.execute(`INSERT INTO settings (key, value, updated_at) VALUES ('forward_auth:404', '{"minRole":"viewer"}', 0)`);

      await runMigrations(db, MIGRATIONS_FOLDER);

      expect((await db.query.domains.findFirst({ where: eq(domains.id, 11) }))?.forwardAuth).toEqual({ minRole: 'admin' });
      expect(await forwardAuthState(db, 11)).toEqual({ minRole: 'admin' });
      // No domain 404: the row is still a fallback, and the owned-settings sweep can remove it.
      expect((await forwardAuthDomains(db)).has(404)).toBe(true);
    } finally {
      client?.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('writes the column, removes the row, and goes with the domain', async () => {
    const { db, client } = createDb({ url: ':memory:' });
    try {
      await runMigrations(db);
      await seed(db);

      await setForwardAuth(db, 11, { minRole: 'member' });
      expect((await db.query.domains.findFirst({ where: eq(domains.id, 11) }))?.forwardAuth).toEqual({ minRole: 'member' });
      expect(await db.select().from(settings)).toHaveLength(0);
      expect((await forwardAuthDomains(db)).has(11)).toBe(true);

      // Off: the column empties and the domain is no longer protected.
      await setForwardAuth(db, 11, null);
      expect(await storedForwardAuth(db, 11)).toBeNull();
      expect((await forwardAuthDomains(db)).has(11)).toBe(false);

      // A row written the old way is still read, and an unreadable one still denies.
      await db.run(sql`insert into settings (key, value, updated_at) values ('forward_auth:11', '{"minRole":"owner"}', 0)`);
      expect(await forwardAuthState(db, 11)).toEqual({ minRole: 'owner' });
      expect((await forwardAuthDomains(db)).has(11)).toBe(true);
      await db.run(sql`update settings set value = '"garbage"' where key = 'forward_auth:11'`);
      expect(await forwardAuthState(db, 11)).toBe('invalid');

      // The column goes with its domain; nothing is left to read or protect.
      await db.delete(domains).where(eq(domains.id, 11));
      expect(await storedForwardAuth(db, 11)).toBeNull();
    } finally {
      client?.close();
    }
  });
});
