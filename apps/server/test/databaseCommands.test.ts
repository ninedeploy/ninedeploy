import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ENGINES } from '../src/engine/database.js';
import {
  AGENT_REDIS_FAMILY_VERSION,
  saveReplyProblem,
  DATABASE_ENGINES,
  DUMPABLE_ENGINES,
  dbCommandEnv,
  dumpCommands,
  dumpTmpPath,
  MYSQL_CNF_VAR,
  MONGO_SERVER_EXCLUDED,
  mysqlClientConfig,
  mysqlCommand,
  isDatabaseEngine,
  isRedisFamily,
  mysqlHelpCommand,
  NODE_ENGINES_NEEDING_NEWER_AGENT,
  parseSizeOutput,
  probeCommand,
  probeSucceeded,
  REDIS_DUMP_PATH,
  REDIS_FAMILY_ENGINES,
  redisCliCommand,
  restoreCommand,
  restoreTmpPath,
  sandboxFlagFrom,
  sizeCommand,
} from '../src/lib/databaseCommands.js';

/**
 * Multi-node T6 (design §5.4): the node's `db.exec` and `db.dump` /
 * `db.restore` build their docker argv from lib/databaseCommands.ts. Each
 * builder must equal, byte for byte, what the panel host's engine function
 * sent for the same engine in the v0.15.0 recording
 * (fixtures/databaseArgv015.json) — so a node dump IS a panel dump, and a
 * size or credential probe asks the same question.
 */

type Event = { fn: string; args?: string[]; opts?: { env?: Record<string, string> } };
const fixture = JSON.parse(readFileSync(new URL('./fixtures/databaseArgv015.json', import.meta.url), 'utf8')) as Record<string, { events: Event[] }>;
const UUID = '00000000-0000-4000-8000-000000000000';
const PW = 'pw-secret';
/** The recorded docker calls of a scenario, as the command (argv and the variables it forwards) the builders return. */
const docker = (name: string, fn: 'run' | 'capture' = 'run') =>
  fixture[name]!.events.filter((e) => e.fn === fn).map((e) => ({ argv: e.args!, env: e.opts?.env ?? {} }));

const ROWS = [
  ['postgres', 'nd-db-postgres'],
  ['mysql', 'nd-db-mysql'],
  ['mariadb', 'nd-db-mariadb'],
  ['redis', 'nd-db-redis'],
  ['valkey', 'nd-db-valkey'],
  ['mongo', 'nd-db-mongo'],
  ['clickhouse', 'nd-db-clickhouse'],
  ['meilisearch', 'nd-db-meilisearch'],
  ['rabbitmq', 'nd-db-rabbitmq'],
] as const;

describe('the shared builders equal the v0.15.0 panel-host argv', () => {
  for (const [engine, cn] of ROWS) {
    it(`${engine}: size, probe and sandbox queries`, () => {
      const size = docker(`${engine} size`, 'capture');
      expect(sizeCommand(engine, cn, PW)).toEqual(size[0] ?? null);
      const probe = docker(`${engine} probe credentials`, 'capture');
      expect(probeCommand(engine, cn, PW)).toEqual(probe[0] ?? null);
      const help = docker(`${engine} probe sandbox`, 'capture');
      expect(mysqlHelpCommand(engine, cn)).toEqual(help[0]?.argv ?? null);
    });

    it(`${engine}: the dump and the restore`, () => {
      if (!DUMPABLE_ENGINES.has(engine)) {
        expect(fixture[`${engine} backup`]!.events).toEqual([]);
        expect(() => dumpCommands(engine, cn, dumpTmpPath(UUID), PW)).toThrow(`backup not supported for ${engine}`);
        expect(() => restoreCommand(engine, cn, restoreTmpPath(UUID), PW)).toThrow(`restore not supported for ${engine}`);
        return;
      }
      const backup = docker(`${engine} backup`);
      const plan = dumpCommands(engine, cn, dumpTmpPath(UUID), PW);
      // The dump command, then (panel host) `docker cp` of exactly plan.file, then the cleanup.
      expect(backup[0]).toEqual(plan.dump);
      expect(backup[1]!.argv[0]).toBe('cp');
      expect(backup[1]!.argv[1]).toBe(`${cn}:${plan.file}`);
      expect(backup[2]?.argv ?? null).toEqual(plan.cleanup);
      if (engine === 'redis' || engine === 'valkey') return; // stop / cp / start: no command of its own
      const restore = docker(`${engine} restore`);
      expect(restore[1]).toEqual(restoreCommand(engine, cn, restoreTmpPath(UUID), PW));
    });
  }

  it('the credentials the builders use are the ones ENGINES declares', () => {
    for (const engine of ['postgres', 'mongo'] as const) expect(ENGINES[engine]!.username()).toBe('nine');
    expect(ENGINES['postgres']!.dbName()).toBe('app');
    expect(new Set(DATABASE_ENGINES)).toEqual(new Set(Object.keys(ENGINES)));
  });
});

describe('output parsing (what the panel host reads)', () => {
  it('sizes, probes and sandbox flags', () => {
    expect(parseSizeOutput('postgres', '4242\n')).toBe(4242);
    expect(parseSizeOutput('redis', '# Memory\nused_memory:777\n')).toBe(777);
    expect(parseSizeOutput('mongo', 'x 31337.5')).toBe(31337.5);
    expect(parseSizeOutput('mysql', 'garbage')).toBe(0);
    expect(probeSucceeded('postgres', ' 1\n')).toBe(true);
    expect(probeSucceeded('redis', 'PONG')).toBe(true);
    expect(probeSucceeded('redis', 'NOAUTH')).toBe(false);
    expect(sandboxFlagFrom('mariadb', '  --sandbox  x')).toBe('--sandbox');
    expect(sandboxFlagFrom('mysql', '  --system-command  x')).toBe('--system-command=OFF');
    expect(sandboxFlagFrom('mysql', 'nothing')).toBeNull();
  });
});

describe('0.15.6: keydb and dragonfly share the redis family builders', () => {
  const NEW = [
    ['keydb', 'nd-db-keydb', 'keydb-cli'],
    ['dragonfly', 'nd-db-dragonfly', 'redis-cli'],
  ] as const;

  it('the engine list gained exactly keydb and dragonfly, after the nine that existed', () => {
    expect([...DATABASE_ENGINES]).toEqual([
      'postgres', 'mysql', 'mariadb', 'redis', 'mongo', 'valkey', 'clickhouse', 'meilisearch', 'rabbitmq', 'keydb', 'dragonfly',
    ]);
    expect(new Set(DATABASE_ENGINES)).toEqual(new Set(Object.keys(ENGINES)));
    expect([...REDIS_FAMILY_ENGINES].sort()).toEqual(['dragonfly', 'keydb', 'redis', 'valkey']);
    for (const engine of ['postgres', 'mysql', 'mariadb', 'mongo', 'clickhouse', 'meilisearch', 'rabbitmq']) expect(isRedisFamily(engine)).toBe(false);
    for (const [engine] of NEW) {
      expect(isRedisFamily(engine)).toBe(true);
      expect(DUMPABLE_ENGINES.has(engine)).toBe(true);
      expect(isDatabaseEngine(engine)).toBe(true);
      expect(NODE_ENGINES_NEEDING_NEWER_AGENT.has(engine)).toBe(true);
    }
    expect(NODE_ENGINES_NEEDING_NEWER_AGENT.has('redis')).toBe(false);
    expect(NODE_ENGINES_NEEDING_NEWER_AGENT.has('valkey')).toBe(false);
    expect(AGENT_REDIS_FAMILY_VERSION).toBe('0.15.6');
  });

  it('redis and valkey: redis-cli with the password forwarded as REDISCLI_AUTH (it rode -a until 0.18.28)', () => {
    for (const engine of ['redis', 'valkey']) {
      expect(redisCliCommand(engine, 'c', PW, 'PING')).toEqual({ argv: ['exec', '-e', 'REDISCLI_AUTH', 'c', 'redis-cli', 'PING'], env: { REDISCLI_AUTH: PW } });
      expect(dumpCommands(engine, 'c', dumpTmpPath(UUID), PW)).toEqual({
        dump: { argv: ['exec', '-e', 'REDISCLI_AUTH', 'c', 'redis-cli', 'SAVE'], env: { REDISCLI_AUTH: PW } },
        file: '/data/dump.rdb',
        cleanup: null,
      });
    }
  });

  for (const [engine, cn, cli] of NEW) {
    it(`${engine}: size, probe and dump`, () => {
      // Every engine runs its client inside its own container: the Dragonfly image ships a real redis-cli.
      const run = (...cmd: string[]) => ['exec', '-e', 'REDISCLI_AUTH', cn, cli, ...cmd];
      expect(sizeCommand(engine, cn, PW)).toEqual({ argv: run('INFO', 'memory'), env: { REDISCLI_AUTH: PW } });
      expect(probeCommand(engine, cn, PW)).toEqual({ argv: run('PING'), env: { REDISCLI_AUTH: PW } });
      expect(mysqlHelpCommand(engine, cn)).toBeNull();
      const plan = dumpCommands(engine, cn, dumpTmpPath(UUID), PW);
      expect(plan).toEqual({ dump: { argv: run('SAVE', ...(engine === 'dragonfly' ? ['RDB'] : [])), env: { REDISCLI_AUTH: PW } }, file: REDIS_DUMP_PATH, cleanup: null });
      expect(REDIS_DUMP_PATH).toBe('/data/dump.rdb');
      // A restore has no command: it is stop / copy over dump.rdb / start (same as redis).
      expect(() => restoreCommand(engine, cn, restoreTmpPath(UUID), PW)).toThrow(`restore not supported for ${engine}`);
    });

    it(`${engine}: output parsing`, () => {
      expect(parseSizeOutput(engine, '# Memory\r\nused_memory:5150\r\nused_memory_human:5K\r\n')).toBe(5150);
      expect(parseSizeOutput(engine, 'ERR')).toBe(0);
      expect(probeSucceeded(engine, 'PONG\n')).toBe(true);
      expect(probeSucceeded(engine, 'NOAUTH Authentication required.')).toBe(false);
      expect(probeSucceeded(engine, '1')).toBe(false);
    });
  }

  it('a SAVE reply is checked for every Redis-family engine', () => {
    for (const engine of ['redis', 'valkey', 'keydb', 'dragonfly']) {
      expect(saveReplyProblem(engine, 'OK\n')).toBeNull();
      expect(saveReplyProblem(engine, 'warning\nOK')).toBeNull();
      expect(saveReplyProblem(engine, '(error) ERR nope')).toBe('SAVE did not answer OK: (error) ERR nope');
      expect(saveReplyProblem(engine, '')).toBe('SAVE did not answer OK: no reply');
      expect(saveReplyProblem(engine, 'x'.repeat(500))).toBe(`SAVE did not answer OK: ${'x'.repeat(300)}`);
    }
    expect(saveReplyProblem('postgres', '(error) ERR nope')).toBeNull();
  });

  it('dragonfly goes through docker exec redis-cli like redis (no client container), keydb through keydb-cli; the password never rides the argv', () => {
    expect(redisCliCommand('dragonfly', 'nd-db-x', PW, 'PING').argv).toEqual(['exec', '-e', 'REDISCLI_AUTH', 'nd-db-x', 'redis-cli', 'PING']);
    expect(redisCliCommand('dragonfly', 'nd-db-x', PW, 'PING')).toEqual(redisCliCommand('redis', 'nd-db-x', PW, 'PING'));
    expect(redisCliCommand('keydb', 'nd-db-x', PW, 'PING').argv).toEqual(['exec', '-e', 'REDISCLI_AUTH', 'nd-db-x', 'keydb-cli', 'PING']);
    for (const command of [redisCliCommand('dragonfly', 'c', PW, 'PING'), redisCliCommand('keydb', 'c', PW, 'PING')]) {
      expect(command.argv).not.toContain(PW);
      expect(command.argv).not.toContain('-a');
      expect(command.env).toEqual({ REDISCLI_AUTH: PW });
      expect(command.argv).not.toContain('run');
    }
  });
});

describe('passwords never ride the argv (PostgreSQL, MySQL, MariaDB, MongoDB, the Redis family)', () => {
  const SECRET = 'Sec#1"x;z $q';
  const everyCommand = (engine: string, cn: string) => [
    sizeCommand(engine, cn, SECRET),
    probeCommand(engine, cn, SECRET),
    dumpCommands(engine, cn, dumpTmpPath(UUID), SECRET).dump,
    // The Redis family restores by copying dump.rdb: no command of its own.
    ...(isRedisFamily(engine) ? [] : [restoreCommand(engine, cn, restoreTmpPath(UUID), SECRET)]),
  ].filter((c) => c !== null);

  for (const engine of ['postgres', 'mysql', 'mariadb', 'mongo', 'redis', 'valkey', 'keydb', 'dragonfly'] as const) {
    it(`${engine}: no argv element holds the password; the probe's goes in env`, () => {
      for (const command of everyCommand(engine, `nd-db-${engine}`)) {
        for (const arg of command!.argv) expect(arg).not.toContain('Sec#1');
      }
      const probe = probeCommand(engine, `nd-db-${engine}`, SECRET)!;
      const secretIn = Object.values(probe.env).join('\n');
      expect(secretIn).toContain('Sec#1');
    });
  }

  it('postgres forwards PGPASSWORD by name only, and signs in over its own address with no clear-text password', () => {
    const probe = probeCommand('postgres', 'nd-db-pg', SECRET)!;
    expect(probe.argv.slice(0, 8)).toEqual(['exec', '-e', 'PGPASSWORD', '-e', 'PGREQUIREAUTH', 'nd-db-pg', 'sh', '-c']);
    // The address from the container's /etc/hosts, never Docker's DNS, never the trusted socket or 127.0.0.1.
    expect(probe.argv[8]).toBe('h=$(hostname -i 2>/dev/null | cut -d" " -f1); [ -n "$h" ] || { echo "no container address" >&2; exit 2; }; exec psql -h "$h" "$@"');
    expect(probe.argv.slice(9)).toEqual(['sh', '-U', 'nine', '-d', 'app', '-tAc', 'SELECT 1']);
    expect(probe.env).toEqual({ PGPASSWORD: SECRET, PGREQUIREAUTH: 'scram-sha-256,md5' });
  });

  it('the mysql and mariadb probe signs in over TCP, which the image\'s temporary first-start server does not have', () => {
    // On a first start the entrypoint runs a temporary server on the socket alone and sets the root password on it: a probe over
    // the socket is answered by it, and the socket is then gone until the real server is up (measured on mysql:9.7: answered 0.7 s
    // before the socket went away, gone for 1.2 s). The temporary server has no TCP; a service reaches the database over it.
    for (const [engine, client] of [['mysql', 'mysql'], ['mariadb', 'mariadb']] as const) {
      const probe = probeCommand(engine, 'nd-db-my', SECRET)!;
      expect(probe.argv.slice(7)).toEqual(['sh', client, '-uroot', '-N', '-h', '127.0.0.1', '--protocol=tcp', '-e', 'SELECT 1']);
      expect(probe.env).toEqual({ [MYSQL_CNF_VAR]: mysqlClientConfig(SECRET) });
    }
  });

  it('mysql and mariadb read an option file on fd 3, the dump (if any) on stdin', () => {
    const plain = mysqlCommand('nd-db-my', 'mysql', SECRET, ['-uroot', '-N', '-e', 'SELECT 1']);
    expect(plain.argv.slice(0, 7)).toEqual(['exec', '-e', MYSQL_CNF_VAR, 'nd-db-my', 'sh', '-c', expect.stringContaining('--defaults-extra-file=/dev/fd/3')]);
    expect(plain.argv.slice(7)).toEqual(['sh', 'mysql', '-uroot', '-N', '-e', 'SELECT 1']);
    expect(plain.env).toEqual({ [MYSQL_CNF_VAR]: mysqlClientConfig(SECRET) });
    const fromFile = mysqlCommand('nd-db-my', 'mariadb', SECRET, ['-uroot'], '/tmp/dump.sql');
    expect(fromFile.argv[6]).toContain('< "$f"');
    expect(fromFile.argv.slice(7)).toEqual(['sh', '/tmp/dump.sql', 'mariadb', '-uroot']);
    // The restore of a backup: stdin, never `-e "source …"` (MySQL 9 ignores client commands in -e).
    const restore = restoreCommand('mysql', 'nd-db-my', '/tmp/r.sql', SECRET);
    expect(restore.argv.join(' ')).not.toContain('source');
    expect(restore.argv.slice(7)).toEqual(['sh', '/tmp/r.sql', 'mysql', '-uroot']);
    // MySQL drops an older backup's GTID_PURGED statement first, rewriting the copy only when it holds one
    // (a failed sed stops the restore); MariaDB has no such statement.
    const lines = restore.argv[6]!.split('\n');
    expect(lines[0]).toBe('f="$1"; c="$2"; shift 2');
    expect(lines[1]).toMatch(/^if grep -q '\^SET @@GLOBAL\.GTID_PURGED=' "\$f"; then sed -i -e '\/\^SET @@GLOBAL\.GTID_PURGED=\/\{$/);
    expect(restore.argv[6]).toContain(`' "$f" || exit 1; fi\nexec "$c" --defaults-extra-file=/dev/fd/3`);
    expect(restoreCommand('mariadb', 'nd-db-my', '/tmp/r.sql', SECRET).argv[6]).not.toContain('GTID');
    // Backups: MySQL's without the statement, MariaDB's without a flag it does not know.
    expect(dumpCommands('mysql', 'c', '/tmp/d', SECRET).dump.argv).toContain('--set-gtid-purged=OFF');
    expect(dumpCommands('mariadb', 'c', '/tmp/d', SECRET).dump.argv).not.toContain('--set-gtid-purged=OFF');
  });

  it('N13: the application database alone, for a copy that must keep credentials of its own (mysql and mariadb); the other engines change nothing', () => {
    for (const engine of ['mysql', 'mariadb'] as const) {
      const whole = dumpCommands(engine, 'c', '/tmp/d', SECRET);
      const app = dumpCommands(engine, 'c', '/tmp/d', SECRET, { applicationOnly: true });
      expect(whole.dump.argv).toContain('--all-databases');
      const at = whole.dump.argv.indexOf('--all-databases');
      const appAt = app.dump.argv.indexOf('--databases');
      expect(at).toBeGreaterThan(0);
      expect(app.dump.argv.slice(appAt, appAt + 2)).toEqual(['--databases', 'app']);
      // Nothing else moves: the same dumper, flags, file and password channel.
      expect([...app.dump.argv.slice(0, appAt), '--all-databases', ...app.dump.argv.slice(appAt + 2)]).toEqual(whole.dump.argv);
      expect(app.dump.env).toEqual(whole.dump.env);
      expect([app.file, app.cleanup]).toEqual([whole.file, whole.cleanup]);
    }
    for (const engine of ['postgres', 'redis', 'mongo'] as const) {
      expect(dumpCommands(engine, 'c', '/tmp/d', SECRET, { applicationOnly: true })).toEqual(dumpCommands(engine, 'c', '/tmp/d', SECRET));
    }
  });

  it('N13: a mongo restore with the server\'s own databases left out, for a copy; the other engines have no such scope', () => {
    expect(MONGO_SERVER_EXCLUDED).toEqual(['--nsExclude', 'admin.*', '--nsExclude', 'config.*', '--nsExclude', 'local.*']);
    const whole = restoreCommand('mongo', 'c', '/tmp/r.archive', SECRET);
    const copy = restoreCommand('mongo', 'c', '/tmp/r.archive', SECRET, { withoutServer: true });
    expect(whole.argv.slice(-3)).toEqual(['--archive=/tmp/r.archive', '--gzip', '--drop']);
    expect(copy.argv.slice(-9)).toEqual(['--archive=/tmp/r.archive', '--gzip', '--drop', ...MONGO_SERVER_EXCLUDED]);
    // Nothing else moves: the same tool, user and password channel.
    expect([...copy.argv.slice(0, -9), ...whole.argv.slice(-3)]).toEqual(whole.argv);
    expect(copy.env).toEqual(whole.env);
    // A scope another engine does not have is refused, so a wrong wiring cannot pass as a whole restore.
    for (const engine of ['postgres', 'mysql', 'mariadb'] as const) {
      expect(() => restoreCommand(engine, 'c', '/tmp/r.sql', SECRET, { withoutServer: true })).toThrow(`a restore without the server's databases is for mongo, not ${engine}`);
    }
  });

  it('the option file escapes backslash and double quote, and nothing else', () => {
    const BS = String.fromCharCode(92);
    expect(mysqlClientConfig(`a"b${BS}c#d;e $f'g`)).toBe(`[client]\npassword="a${BS}"b${BS}${BS}c#d;e $f'g"\n`);
  });

  it('spawn options carry the variables only when there are some', () => {
    expect(dbCommandEnv({ argv: [], env: {} })).toEqual({});
    expect(dbCommandEnv({ argv: [], env: { A: '1' } })).toEqual({ env: { A: '1' } });
  });
});
