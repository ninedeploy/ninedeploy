/**
 * Rows and senders for tests that run the real code over a migrated SQLite:
 * databases, services, an in-memory S3, and the webhook payloads the Git
 * providers send. Set no mocks here; each test mocks what it must.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { backupDestinations, createDb, databases, type DB, services, serviceWorkspaces, users, webhooks } from '@ninedeploy/db';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { encrypt } from '../../src/lib/crypto.js';

let n = 0;
export async function freshDb(): Promise<DB> {
  const c = createDb({ url: ':memory:' });
  await c.ready;
  await migrate(c.db, { migrationsFolder: fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)) });
  await c.db.insert(users).values({ id: 1, email: 'a@x.test', name: 'a', passwordHash: 'x', isOperator: true });
  return c.db;
}
export const dbRow = async (db: DB, slug: string, projectId: number | null, over: Record<string, unknown> = {}) =>
  (await db.insert(databases).values({ name: slug, slug, engine: 'postgres', passwordEncrypted: 'x', projectId, volumeName: `nd-db-${slug}-data`, status: 'running', ...over } as never).returning())[0]!;
export const svc = async (db: DB, wsId: number | null, over: Record<string, unknown> = {}) => {
  const slug = `s-${++n}`;
  const [row] = await db.insert(services).values({ name: slug, slug, type: 'docker', ownerUserId: 1, ...over } as never).returning();
  if (wsId) await db.insert(serviceWorkspaces).values({ serviceId: row!.id, workspaceId: wsId });
  return row!;
};

/** In-memory S3 behind global fetch: key = `<host>/<bucket>/<key>`. */
export function fakeS3(onPut?: (key: string) => Promise<void> | void) {
  const objects = new Map<string, Buffer>();
  vi.stubGlobal('fetch', async (url: URL, init: { method: string; body?: Uint8Array }) => {
    const u = new URL(url); const key = u.host + decodeURIComponent(u.pathname);
    if (init.method === 'PUT') { await onPut?.(key); objects.set(key, Buffer.from(init.body ?? '')); return new Response('', { status: 200, headers: { etag: '"e"' } }); }
    if (init.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    const o = objects.get(key);
    return o ? new Response(new Uint8Array(o)) : new Response('', { status: 404 });
  });
  return objects;
}
export async function dest(db: DB, bucket: string, encrypt: (s: string) => string) {
  const [d] = await db.insert(backupDestinations).values({ name: bucket, endpoint: 'https://s3.test', region: 'r', bucket, prefix: 'nd', accessKeyId: 'k', secretKeyEncrypted: encrypt('s'), active: true } as never).returning();
  return d!;
}

export const SECRET = ['wh', 'sec'].join('');
export const sha = (c: string) => c.repeat(40);
/** A file database: the preview path opens a transaction, which an in-memory client cannot. */
export async function fileDb(): Promise<DB> {
  const c = createDb({ url: `file:${path.join(mkdtempSync(path.join(tmpdir(), 'nd-cigit-')), 't.db').split(path.sep).join('/')}` });
  await c.ready;
  await migrate(c.db, { migrationsFolder: fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)) });
  await c.db.insert(users).values({ id: 1, email: 'a@x.test', name: 'a', passwordHash: 'x', isOperator: true, isInstanceOperator: true } as never);
  return c.db;
}
export async function parentWithHook(db: DB, over: Record<string, unknown> = {}, hook: Record<string, unknown> = {}) {
  const [s] = await db.insert(services).values({ id: 5, name: 'web', slug: 'web', type: 'docker', ownerUserId: 1, branch: 'main', repoUrl: 'https://git.acme.test/acme/app.git', status: 'running', previewDeploymentsEnabled: true, ...over } as never).returning();
  await db.insert(webhooks).values({ id: 1, serviceId: 5, branch: 'main', secretEncrypted: encrypt(SECRET), active: true, ...hook } as never);
  return s!;
}
type App = { inject(o: object): Promise<{ statusCode: number; json(): Record<string, unknown> }> };
/** What Gitea sends: its own headers and the GitHub-compatible ones. */
export async function gitea(app: App, event: string, body: object) {
  const payload = JSON.stringify(body); const hex = createHmac('sha256', SECRET).update(payload).digest('hex'); const id = randomUUID();
  return (await app.inject({ method: 'POST', url: '/hooks/1', payload, headers: { 'content-type': 'application/json', 'x-gitea-event': event, 'x-gitea-delivery': id, 'x-gitea-signature': hex, 'x-github-event': event, 'x-github-delivery': id, 'x-hub-signature-256': `sha256=${hex}` } })).json();
}
export async function gitlab(app: App, event: string, body: object) {
  return (await app.inject({ method: 'POST', url: '/hooks/1', payload: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-gitlab-event': event, 'x-gitlab-token': SECRET, 'x-gitlab-event-uuid': randomUUID() } })).json();
}
export async function githubApp(app: App, hookKey: string, event: string, body: object, secret: string) {
  const payload = JSON.stringify(body);
  return (await app.inject({ method: 'POST', url: `/hooks/github-app/${hookKey}`, payload, headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': randomUUID(), 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}` } })).json();
}
let stamp = 0;
export const mr = (action: string, state: string, commit: string, over: object = {}) => ({ object_kind: 'merge_request', project: { git_http_url: 'https://git.acme.test/acme/app.git' }, object_attributes: { iid: 7, action, state, source_branch: 'feature', title: 'Add it', updated_at: `t${++stamp}`, last_commit: { id: commit }, source: { git_http_url: 'https://git.acme.test/acme/app.git' }, ...over } });
export const pr = (action: string, commit: string, url = 'https://git.acme.test/acme/app.git') => ({ action, number: 7, updated: ++stamp, pull_request: { number: 7, title: 'Add it', user: { login: 'dev' }, head: { ref: 'feature', sha: commit, repo: { id: 555, clone_url: url } } } });
export const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;
