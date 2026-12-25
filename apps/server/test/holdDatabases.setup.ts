import { createRequire } from 'node:module';

/**
 * Keeps every SQLite database a test file opened referenced until its process ends.
 *
 * On Windows libsql 0.5.29 can crash the process (exit code 3221225477) when
 * the garbage collector frees a `:memory:` database that was never closed,
 * and the file fails although its tests passed:
 * https://github.com/tursodatabase/libsql-js/issues/231. A referenced
 * database is not collected, and Vitest ends the process without freeing it.
 * Do not close them all on `exit` instead: that crashed more often.
 *
 * Elsewhere nothing changes. This can go once a libsql release has the fix.
 */
if (process.platform === 'win32') {
  // The copy of libsql that @ninedeploy/db uses. A database is noted when it
  // is first used, because its class cannot be replaced for its importers.
  const fromDb = createRequire(createRequire(import.meta.url).resolve('@ninedeploy/db'));
  const { prototype } = createRequire(fromDb.resolve('@libsql/client'))('libsql') as {
    prototype: Record<'prepare' | 'exec', (this: object, sql: string) => unknown>;
  };
  const held = new Set<object>();
  for (const method of ['prepare', 'exec'] as const) {
    const original = prototype[method];
    prototype[method] = function (sql) {
      held.add(this);
      return original.call(this, sql);
    };
  }
}
