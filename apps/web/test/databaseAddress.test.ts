import { describe, expect, it } from 'vitest';
import { databaseAddress } from '../src/lib/databaseAddress.js';

describe('databaseAddress', () => {
  it('keeps the host and port the API gives', () => {
    expect(databaseAddress({ host: 'db.node', port: 5433, connectionString: 'postgres://u:p@other:1/x' })).toEqual({ host: 'db.node', port: '5433' });
  });

  it('reads them from the connection string when the API leaves them empty', () => {
    expect(databaseAddress({ host: null, port: null, connectionString: 'redis://:pw@nd-db-cache:6379', containerName: 'x' })).toEqual({ host: 'nd-db-cache', port: '6379' });
  });

  it('names the container of a stopped database on the panel host only', () => {
    expect(databaseAddress({ connectionString: null, containerName: 'nd-db-orders', serverId: null })).toEqual({ host: 'nd-db-orders', port: '' });
    expect(databaseAddress({ connectionString: null, containerName: 'nd-db-orders', serverId: 3 })).toEqual({ host: '', port: '' });
  });

  it('copes with a connection string that is not a URL', () => {
    expect(databaseAddress({ connectionString: 'not a url', containerName: null })).toEqual({ host: '', port: '' });
  });
});
