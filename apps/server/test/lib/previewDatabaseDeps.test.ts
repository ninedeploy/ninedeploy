import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * N13: lib/previewDatabases.ts `previewDatabaseDeps` — the production wiring
 * delegates each hand to the engine function it names (wrappers, so module
 * mocks apply), as test/lib/standbyDeps.test.ts does for a standby. The copy
 * of a MySQL or MariaDB database goes through `backupDatabase` with the scope
 * that keeps the server's accounts out of it, and the copy of a mongo
 * database through `restoreDatabase` with the scope that leaves the server's
 * own databases out.
 */
const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-preview-deps-'));
vi.mock('../../src/config.js', () => ({ config: { paths: { backupsDir: path.join(tmp, 'backups') } } }));

const engine = vi.hoisted(() => ({
  calls: [] as string[],
  record: (name: string, value: unknown = undefined) => vi.fn(async (...args: unknown[]) => {
    // A database row by its container, anything else by its JSON; the log is left out.
    const shown = (a: unknown) => (typeof a === 'object' && a !== null && 'containerName' in a ? String((a as { containerName: string }).containerName) : JSON.stringify(a));
    engine.calls.push(`${name}(${args.filter((a) => typeof a !== 'function').map(shown).join(', ')})`);
    return value;
  }),
}));

vi.mock('../../src/engine/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/engine/database.js')>();
  return {
    ...actual,
    backupDatabase: engine.record('backupDatabase'),
    restoreDatabase: engine.record('restoreDatabase'),
    startDatabase: engine.record('startDatabase'),
    stopDatabase: engine.record('stopDatabase'),
    probeDatabaseCredentials: engine.record('probeDatabaseCredentials', true),
    removeVolume: engine.record('removeVolume'),
  };
});
vi.mock('../../src/lib/backupRemote.js', () => ({ fetchRemoteBackup: engine.record('fetchRemoteBackup', 'file') }));

const { previewDatabaseDeps } = await import('../../src/lib/previewDatabases.js');

describe('previewDatabaseDeps', () => {
  it('each hand is the engine function it names, asked with what the journal gives', async () => {
    const d = { id: 4, engine: 'mysql', containerName: 'nd-db-legacy', volumeName: 'nd-db-legacy-data', passwordEncrypted: 'enc:x', username: 'root', dbName: 'app' } as never;
    const log = (line: string) => void line;
    await previewDatabaseDeps.start(d, log);
    await previewDatabaseDeps.ready(d);
    await previewDatabaseDeps.dump(d, 'full.dump', log);
    // The application database alone: what a copy of a MySQL or MariaDB database is made from.
    await previewDatabaseDeps.dumpApplication(d, 'app.dump', log);
    await previewDatabaseDeps.restore(d, 'app.dump', log);
    // The server's own databases left out: what the copy of a mongo database is restored with.
    const mongo = { id: 5, engine: 'mongo', containerName: 'nd-db-nosql', volumeName: 'nd-db-nosql-data', passwordEncrypted: 'enc:x', username: 'nine' } as never;
    await previewDatabaseDeps.restore(mongo, 'backup.dump', log, true);
    await previewDatabaseDeps.fetchRemote({} as never, { id: 9 } as never, 'remote.dump');
    await previewDatabaseDeps.stop(d, log);
    await previewDatabaseDeps.removeVolume('nd-db-gone-data', log);
    expect(engine.calls).toEqual([
      'startDatabase(nd-db-legacy)',
      'probeDatabaseCredentials(nd-db-legacy, 45, 2000)',
      'backupDatabase(nd-db-legacy, "full.dump")',
      // The application database alone: what a copy of a MySQL or MariaDB database is made from.
      'backupDatabase(nd-db-legacy, "app.dump", {"applicationOnly":true})',
      'restoreDatabase(nd-db-legacy, "app.dump")',
      // The server's own databases left out: what the copy of a mongo database is restored with.
      'restoreDatabase(nd-db-nosql, "backup.dump", {"withoutServer":true})',
      'fetchRemoteBackup({}, {"id":9}, "remote.dump")',
      'stopDatabase(nd-db-legacy)',
      'removeVolume("nd-db-gone-data")',
    ]);
  });
});
