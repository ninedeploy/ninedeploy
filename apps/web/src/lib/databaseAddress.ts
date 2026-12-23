/**
 * Where an application reaches a managed database. The API leaves `host` and
 * `port` empty for one on the panel host and gives the connection string
 * instead, so they are read from there; a stopped database has no connection
 * string, but its container name is the host it will have again.
 */
export function databaseAddress(db: {
  host?: string | null;
  port?: number | null;
  connectionString?: string | null;
  containerName?: string | null;
  serverId?: number | null;
}): { host: string; port: string } {
  let host = db.host ?? '';
  let port = db.port ? String(db.port) : '';
  if (db.connectionString && (!host || !port)) {
    try {
      const url = new URL(db.connectionString);
      host ||= url.hostname;
      port ||= url.port;
    } catch {
      // Not a URL (an engine with its own format): keep what is known.
    }
  }
  if (!host && db.serverId == null) host = db.containerName ?? '';
  return { host, port };
}
