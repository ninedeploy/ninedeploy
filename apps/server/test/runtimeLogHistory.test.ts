/**
 * N15 — the runtime logs of a deployment that is no longer running. Docker
 * drops a container's logs when it is removed, and every redeploy removes the
 * previous generation, so the lines an old version printed were gone for good.
 * Just before a generation is removed its last lines are written beside its
 * build log, bounded three ways. On a real migrated SQLite and a temporary log
 * directory: which runtime keeps its logs, what the file holds, the three
 * bounds, what the routes answer.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type DB, deployments as deploymentsTable, runMigrations, services as servicesTable, users } from '@ninedeploy/db';
import { servicesRoutes } from '../src/modules/services.js';
import {
  deploymentIdOfRuntime,
  keepRuntimeLogHistory,
  readRuntimeLogHistory,
  RUNTIME_HISTORY_LINES,
  RUNTIME_HISTORY_MAX_BYTES,
  RUNTIME_HISTORY_PER_SERVICE,
  runtimeLogHistory,
  runtimeHistoryFile,
  tailBytes,
  trimRuntimeLogHistory,
} from '../src/lib/runtimeLogHistory.js';
import { asUser, buildTestApp } from './helpers.js';

const h = vi.hoisted(() => ({ config: { paths: { logsDir: '' } } }));
vi.mock('../src/config.js', () => ({ config: h.config }));

// The one place a container is read. Nothing here may run Docker.
const reads = vi.hoisted(() => ({ of: vi.fn(async (..._a: unknown[]) => ''), live: vi.fn(async (..._a: unknown[]) => '') }));
vi.mock('../src/lib/runtimeLogs.js', () => ({ readRuntimeLogsOf: reads.of, readRuntimeLogs: reads.live }));

vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/exec.js', () => ({ capture: vi.fn(async () => ''), run: vi.fn(async () => undefined) }));
vi.mock('../src/engine/proxy.js', () => ({
  writeDynamicConfig: vi.fn(async () => undefined),
  getAcmeEmail: vi.fn(async () => null),
  getStickyEnabledForService: vi.fn(async () => false),
  NETWORK: 'ninedeploy',
  TRAEFIK_CONTAINER: 'ninedeploy-traefik',
  TRAEFIK_IMAGE: 'traefik:3',
}));
vi.mock('../src/lib/composeWorkspace.js', () => ({
  materialiseComposeFile: vi.fn(() => '/tmp/docker-compose.yml'),
  INLINE_COMPOSE_FILE: 'docker-compose.yml',
  stackWorkspace: vi.fn((id: number) => `/tmp/${id}`),
}));

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));
const OPERATOR = asUser({ id: 1, isOperator: true });
/** The "web" service as the keepers see it: generation 14 is live, 12 and 13 are past. */
const web = { id: 5, slug: 'web', type: 'docker', serverId: null, orchestrator: 'container', isEphemeralPreview: false } as const;

let db: DB;
let base: string;
let dir: string;

beforeEach(async () => {
  reads.of.mockReset();
  reads.of.mockResolvedValue('');
  reads.live.mockReset();
  reads.live.mockResolvedValue('live line');
  base = mkdtempSync(path.join(os.tmpdir(), 'nd-runtime-history-'));
  dir = path.join(base, 'logs');
  mkdirSync(dir, { recursive: true });
  h.config.paths = { logsDir: dir };
  db = createDb({ url: ':memory:' }).db;
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x' });
  await db.insert(servicesTable).values([
    { id: 5, name: 'web', slug: 'web', type: 'docker', ownerUserId: 1, runtimeId: 'web-14' },
    { id: 7, name: 'other', slug: 'other', type: 'docker', ownerUserId: 1, runtimeId: 'other-30' },
  ] as never);
  await db.insert(deploymentsTable).values([
    { id: 12, serviceId: 5, status: 'success' },
    { id: 13, serviceId: 5, status: 'failed' },
    { id: 14, serviceId: 5, status: 'success' },
    { id: 30, serviceId: 7, status: 'failed' },
  ]);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const fileOf = (id: number) => runtimeHistoryFile(id, dir);
/** The ids from 1 up that have a kept file. */
const filesLeft = (upTo: number) => Array.from({ length: upTo }, (_, i) => i + 1).filter((id) => existsSync(fileOf(id)));

describe('which runtime keeps its logs', () => {
  it('reads the deployment from a Docker container name, and nothing from any other name', () => {
    expect(deploymentIdOfRuntime('web', 'web-12')).toBe(12);
    // A slug may itself end in a dash and digits: the service's own prefix decides.
    expect(deploymentIdOfRuntime('web-12', 'web-12-5')).toBe(5);
    expect(deploymentIdOfRuntime('web-12', 'web-12')).toBeNull();
    for (const name of ['web', 'web-12-r2', 'other-12', 'web-', 'web-1e3', 'web-12-13', '']) expect(deploymentIdOfRuntime('web', name)).toBeNull();
  });

  it('keeps the logs of the service’s own Docker generation, on the panel host or on a node', async () => {
    const text = '2026-12-15T10:00:00Z first\n2026-12-15T10:00:01Z second\n\n2026-12-15T10:00:02Z third\n';
    reads.of.mockResolvedValue(text);
    const kept = await keepRuntimeLogHistory(db, web, 'web-12');
    // The empty line inside is a line; the output's last newline only ends the last one.
    expect(kept).toEqual({ kept: true, deploymentId: 12, lines: 4, omittedLines: 0 });
    expect(reads.of).toHaveBeenCalledWith(db, web, 'web-12', RUNTIME_HISTORY_LINES);
    expect(readFileSync(fileOf(12), 'utf8')).toBe(text);
    // On a node the same call is made; readRuntimeLogsOf reads through the agent by serverId.
    reads.of.mockClear();
    const onNode = { ...web, serverId: 3 };
    await keepRuntimeLogHistory(db, onNode, 'web-12');
    expect(reads.of).toHaveBeenCalledWith(db, onNode, 'web-12', RUNTIME_HISTORY_LINES);
  });

  it('keeps nothing for a name that is no generation, and reads no container', async () => {
    for (const name of ['web', 'web-12-r2', 'other-12']) {
      expect(await keepRuntimeLogHistory(db, web, name)).toEqual({ kept: false, reason: 'not-a-generation' });
    }
    expect(reads.of).not.toHaveBeenCalled();
    expect(existsSync(fileOf(12))).toBe(false);
  });

  it('keeps nothing for a Compose stack, a PM2 service, a Swarm service or a preview copy', async () => {
    const cases = [
      { ...web, type: 'compose' as const },
      { ...web, type: 'pm2' as const },
      { ...web, isEphemeralPreview: true as const },
      // A Swarm service's runtime is its service, `nd-<slug>_web`; its old tasks are gone once updated.
      { ...web, orchestrator: 'swarm' as const, runtimeId: 'nd-web_web' },
    ];
    for (const svc of cases) {
      expect(await keepRuntimeLogHistory(db, svc, 'web-12')).toEqual({ kept: false, reason: 'not-kept-for' });
    }
    expect(reads.of).not.toHaveBeenCalled();
    expect(existsSync(fileOf(12))).toBe(false);
  });

  it('reads no container for a deployment that is not the service’s', async () => {
    // Deployment 12 is "web"'s; asked for "other" it is nobody's.
    expect(await keepRuntimeLogHistory(db, { ...web, id: 7 }, 'web-12')).toEqual({ kept: false, reason: 'not-this-service' });
    expect(await keepRuntimeLogHistory(db, web, 'web-99')).toEqual({ kept: false, reason: 'not-this-service' });
    expect(reads.of).not.toHaveBeenCalled();
  });
});

describe('the bounds', () => {
  it('the last bytes of a text, from its first whole line inside the window', () => {
    expect(tailBytes('a\nb\nc', 100)).toEqual({ text: 'a\nb\nc', omittedBytes: 0 });
    // The last 9 bytes of "aaaa\nbbbb\ncccc" are "bbbb\ncccc": they start right after a newline, so no line is left out but "aaaa".
    expect(tailBytes('aaaa\nbbbb\ncccc', 9)).toEqual({ text: 'bbbb\ncccc', omittedBytes: 5 });
    // The last 8 start inside "bbbb": that line, cut in half, is left out.
    expect(tailBytes('aaaa\nbbbb\ncccc', 8)).toEqual({ text: 'cccc', omittedBytes: 10 });
    // One endless line: the window itself, with no line to start at.
    expect(tailBytes('x'.repeat(50), 10)).toEqual({ text: 'x'.repeat(10), omittedBytes: 40 });
  });

  it('a file holds at most RUNTIME_HISTORY_MAX_BYTES, and its first line says what was not kept', async () => {
    const line = (i: number) => `2026-12-15T10:00:00Z ${String(i).padStart(6, '0')} ${'p'.repeat(80)}`;
    reads.of.mockResolvedValue(Array.from({ length: 6000 }, (_, i) => line(i)).join('\n'));
    const kept = await keepRuntimeLogHistory(db, web, 'web-12');
    expect(kept.kept).toBe(true);
    if (!kept.kept) return;
    const text = readFileSync(fileOf(12), 'utf8');
    const [head, ...rest] = text.split('\n');
    expect(head).toBe(`… ${6000 - kept.lines} earlier lines of this deployment's log were not kept (the last ${kept.lines} are)`);
    expect(kept.omittedLines).toBe(6000 - kept.lines);
    expect(Buffer.byteLength(rest.slice(0, -1).join('\n'))).toBeLessThanOrEqual(RUNTIME_HISTORY_MAX_BYTES);
    expect(statSync(fileOf(12)).size).toBeLessThanOrEqual(RUNTIME_HISTORY_MAX_BYTES + 200);
    // The newest lines are the ones kept, whole; the file ends with a newline.
    expect(rest[0]).toBe(line(6000 - kept.lines));
    expect(rest.at(-2)).toBe(line(5999));
    expect(rest.at(-1)).toBe('');
  });

  it('a service keeps the logs of its last RUNTIME_HISTORY_PER_SERVICE deployments', async () => {
    // Deployments 3..13 have a file from earlier redeploys; 12 is kept again now.
    for (let id = 3; id <= 11; id++) await db.insert(deploymentsTable).values({ id, serviceId: 5, status: 'success' });
    for (let id = 3; id <= 13; id++) writeFileSync(fileOf(id), `line of ${id}\n`);
    reads.of.mockResolvedValue('kept now');
    expect(await keepRuntimeLogHistory(db, web, 'web-12')).toEqual({ kept: true, deploymentId: 12, lines: 1, omittedLines: 0 });
    // The newest ten deployments are 5..14; 14 is live and has no file.
    expect(filesLeft(14)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(readFileSync(fileOf(12), 'utf8')).toBe('kept now\n');
  });

  it('nothing is kept of a container that printed nothing, and a container that cannot be read keeps nothing and throws nothing', async () => {
    expect(await keepRuntimeLogHistory(db, web, 'web-12')).toEqual({ kept: false, reason: 'nothing-to-read' });
    reads.of.mockRejectedValue(new Error('No such container'));
    expect(await keepRuntimeLogHistory(db, web, 'web-12')).toEqual({ kept: false, reason: 'unreadable' });
    expect(existsSync(fileOf(12))).toBe(false);
  });

  it('writes nowhere when the panel has no absolute log directory, and reads no container for it', async () => {
    h.config.paths = { logsDir: '' };
    reads.of.mockResolvedValue('line\n');
    expect(await keepRuntimeLogHistory(db, web, 'web-12')).toEqual({ kept: false, reason: 'unreadable' });
    expect(reads.of).not.toHaveBeenCalled();
    expect(existsSync(path.join(process.cwd(), '12.runtime.log'))).toBe(false);
  });
});

describe('reading and listing', () => {
  it('reads the last lines of a kept log, or null when none was kept', () => {
    expect(readRuntimeLogHistory(12, 10, dir)).toBeNull();
    writeFileSync(fileOf(12), 'one\ntwo\nthree\n');
    expect(readRuntimeLogHistory(12, 10, dir)).toBe('one\ntwo\nthree');
    expect(readRuntimeLogHistory(12, 2, dir)).toBe('two\nthree');
  });

  it('lists the kept deployments of a service, newest first, with their sizes — and nothing of another service or another file', async () => {
    expect(await runtimeLogHistory(db, 5, path.join(base, 'missing'))).toEqual([]);
    writeFileSync(fileOf(12), 'twelve\n');
    writeFileSync(fileOf(13), 'thirteen\n');
    writeFileSync(fileOf(30), 'thirty!\n');
    writeFileSync(path.join(dir, '14.log'), 'a build log');
    writeFileSync(path.join(dir, 'abc.runtime.log'), 'not a deployment');
    writeFileSync(path.join(dir, '12.runtime.log.bak'), 'not a kept log');
    expect(await runtimeLogHistory(db, 5, dir)).toEqual([
      { id: 13, status: 'failed', createdAt: expect.any(String), bytes: 9 },
      { id: 12, status: 'success', createdAt: expect.any(String), bytes: 7 },
    ]);
    expect((await runtimeLogHistory(db, 7, dir)).map((entry) => entry.id)).toEqual([30]);
    // The count bound looks at a service's own deployments only.
    expect(await trimRuntimeLogHistory(db, 7)).toBe(0);
    expect(existsSync(fileOf(30))).toBe(true);
  });
});

describe('the routes', () => {
  const app = async () => {
    const built = await buildTestApp({ db });
    await built.register(servicesRoutes, { prefix: '/services' });
    return built;
  };

  it('answers the kept logs of a past deployment, and the live ones when the deployment that runs is named', async () => {
    writeFileSync(fileOf(12), '2026-12-15T09:59:59Z old one\n2026-12-15T09:59:59Z old two\n');
    const server = await app();
    const old = await server.inject({ method: 'GET', url: '/services/5/logs?deployment=12&tail=1', headers: OPERATOR });
    expect(old.statusCode).toBe(200);
    expect(old.json()).toEqual({ lines: '2026-12-15T09:59:59Z old two', deployment: 12 });
    expect(reads.live).not.toHaveBeenCalled();
    // The live generation named as a deployment reads the running container, as before.
    const live = await server.inject({ method: 'GET', url: '/services/5/logs?deployment=14', headers: OPERATOR });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ lines: 'live line' });
    expect(reads.live).toHaveBeenCalledWith(db, expect.objectContaining({ id: 5 }), 300);
    const plain = await server.inject({ method: 'GET', url: '/services/5/logs', headers: OPERATOR });
    expect(plain.json()).toEqual({ lines: 'live line' });
  });

  it('says that a deployment’s logs were not kept, naming the ones that are, and hides another service’s deployment', async () => {
    writeFileSync(fileOf(12), 'old\n');
    const server = await app();
    const none = await server.inject({ method: 'GET', url: '/services/5/logs?deployment=13', headers: OPERATOR });
    expect(none.statusCode).toBe(404);
    expect(none.json().error.message).toBe(
      `The runtime logs of deployment #13 were not kept. They are kept for a Docker service when a later deploy removes it, on the panel host or on a node: its last ${RUNTIME_HISTORY_LINES} lines, ${RUNTIME_HISTORY_PER_SERVICE} deployments back, for 30 days. Kept here: #12.`,
    );
    // Deployment 30 is "other"'s: for "web" it does not exist.
    const foreign = await server.inject({ method: 'GET', url: '/services/5/logs?deployment=30', headers: OPERATOR });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.message).toBe('Deployment not found');
    // An unusable value reads as left out: the live logs.
    const unusable = await server.inject({ method: 'GET', url: '/services/5/logs?deployment=abc', headers: OPERATOR });
    expect(unusable.statusCode).toBe(200);
    expect(unusable.json()).toEqual({ lines: 'live line' });
  });

  it('lists the deployments whose logs are kept, of that service alone', async () => {
    const server = await app();
    const empty = await server.inject({ method: 'GET', url: '/services/5/log-history', headers: OPERATOR });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ deployments: [] });
    writeFileSync(fileOf(12), 'old\n');
    writeFileSync(fileOf(30), 'other\n');
    const list = await server.inject({ method: 'GET', url: '/services/5/log-history', headers: OPERATOR });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ deployments: [{ id: 12, status: 'success', bytes: 4 }] });
    expect((await server.inject({ method: 'GET', url: '/services/999/log-history', headers: OPERATOR })).statusCode).toBe(404);
  });
});
