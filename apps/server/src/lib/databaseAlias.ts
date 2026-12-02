/**
 * The environment variable a service gets a database's connection string in
 * when an attachment names no alias. One per engine family; the panel's own
 * default when a database is attached (modules/databases.ts) and the one the
 * instance file assumes when an attachment omits `alias` (N14, lib/instanceGitops.ts).
 */
export function aliasFor(engine: string): string {
  switch (engine.toLowerCase()) {
    case 'redis':
    case 'valkey':
    case 'keydb':
    case 'dragonfly':
      return 'REDIS_URL';
    case 'mongo':
    case 'mongodb':
      return 'MONGODB_URI';
    case 'mysql':
    case 'mariadb':
      return 'MYSQL_URL';
    case 'clickhouse':
      return 'CLICKHOUSE_URL';
    case 'meilisearch':
      return 'MEILISEARCH_URL';
    case 'rabbitmq':
      return 'RABBITMQ_URL';
    default:
      return 'DATABASE_URL';
  }
}
