import { describe, expect, it } from 'vitest';
import { aliasFor } from '../../src/lib/databaseAlias.js';

describe("aliasFor: the variable a database's connection string goes in when none is named", () => {
  it('is one per engine family, whatever the case the engine is written in', () => {
    expect(Object.fromEntries(['postgres', 'mysql', 'mariadb', 'redis', 'mongo', 'valkey', 'clickhouse', 'meilisearch', 'rabbitmq', 'keydb', 'dragonfly'].map((engine) => [engine, aliasFor(engine)]))).toEqual({
      postgres: 'DATABASE_URL',
      mysql: 'MYSQL_URL',
      mariadb: 'MYSQL_URL',
      redis: 'REDIS_URL',
      mongo: 'MONGODB_URI',
      valkey: 'REDIS_URL',
      clickhouse: 'CLICKHOUSE_URL',
      meilisearch: 'MEILISEARCH_URL',
      rabbitmq: 'RABBITMQ_URL',
      keydb: 'REDIS_URL',
      dragonfly: 'REDIS_URL',
    });
    expect(aliasFor('MongoDB')).toBe('MONGODB_URI');
    expect(aliasFor('something-else')).toBe('DATABASE_URL');
  });
});
