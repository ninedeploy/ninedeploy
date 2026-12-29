import { describe, expect, it, vi } from 'vitest';
import { databaseLog } from '../../src/lib/databaseFailure.js';
import { conflict, HttpError, nodeUnreachable } from '../../src/lib/errors.js';

describe('databaseLog', () => {
  it('adds the last line that says why to a bare exit code', () => {
    const info = vi.fn();
    const warn = vi.fn();
    const said = databaseLog({ info, warn });
    said.log('Using default tag');
    said.log('Error response from daemon: Get "https://registry-1.docker.io/v2/": connection refused');
    said.log("See 'docker run --help'.");
    const err = said.failed('Failed to start database', new Error('`docker pull redis:8.8` exited with code 1')) as HttpError;
    expect(err.statusCode).toBe(400);
    expect(err.message).toBe('Failed to start database: `docker pull redis:8.8` exited with code 1: Error response from daemon: Get "https://registry-1.docker.io/v2/": connection refused');
    expect(info).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ component: 'database' }), 'Failed to start database');
  });

  it('never repeats a statement with a password in it', () => {
    const said = databaseLog({ info: vi.fn(), warn: vi.fn() });
    said.log("ERROR:  cannot run: ALTER ROLE nine PASSWORD 's3cret'");
    expect(said.failed('x', new Error('exited with code 1')).message).toBe('x: exited with code 1');
  });

  it('keeps an answer written for the person, and a silent node', () => {
    const said = databaseLog({ info: vi.fn(), warn: vi.fn() });
    said.log('error: nothing to do with it');
    const refusal = conflict('Stop the standby first');
    const silent = nodeUnreachable(new Error('fetch failed'));
    expect(said.failed('x', refusal)).toBe(refusal);
    expect(said.failed('x', silent)).toBe(silent);
  });

  it("takes an agent's own words out of its answer", () => {
    const said = databaseLog({ info: vi.fn(), warn: vi.fn() });
    const err = said.failed('shop could not be restarted', new Error('agent docker.restart failed (400): {"error":{"code":"bad_params","message":"Database container \\"nd-db-shop\\" does not exist on this node"}}'));
    expect(err.message).toBe('shop could not be restarted: Database container "nd-db-shop" does not exist on this node');
    expect(said.failed('x', 'plain text').message).toBe('x: plain text');
  });
});
