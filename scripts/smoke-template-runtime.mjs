import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
// --registry=<file> smokes a candidate bundle (for example a Coolify mirror
// from buildTemplateMirror.ts) before its entries are promoted into the
// bundled registry; the default is the bundled registry itself.
const registryFile = opt('registry', null);
const registry = JSON.parse(
  await readFile(registryFile ?? new URL('../apps/server/src/templates/registry.json', import.meta.url), 'utf8'),
);
const has = (name) => args.includes(`--${name}`);
const requested = opt('ids', '').split(',').filter(Boolean);
const timeoutSeconds = Number(opt('timeout', 300));
const outPath = opt('out', null);
const all = has('all');
if (!all && requested.length === 0) {
  process.stderr.write('Usage: node scripts/smoke-template-runtime.mjs --all | --ids=n8n,gitea [--registry=bundle.json] [--timeout=300] [--out=results.json]\n');
  process.exit(2);
}

// An id a template was renamed from (A8: the ids that named the catalog they came from) names the same template: an older bundle, an older results file or an older env entry is read under today's ids (apps/server/src/templates/renames.json).
const RENAMES = JSON.parse(await readFile(new URL('../apps/server/src/templates/renames.json', import.meta.url), 'utf8'));
const canonical = (id) => RENAMES[id] ?? id;
// An older bundle (one built before the ids were renamed) is read under today's ids.
const byId = new Map(registry.templates.map((template) => [canonical(template.id), template]));
const ids = all ? registry.templates.map((template) => canonical(template.id)) : requested.map(canonical);
const unknown = ids.filter((id) => !byId.has(id));
if (unknown.length > 0) throw new Error(`Unknown template IDs: ${unknown.join(', ')}`);

// Profile per template — every catalog entry must be runnable by exactly one:
// plain   single image, env + volume, probe the template port
// socket  plain + read-only docker.sock mount (portainer/dozzle/dockge/…)
// db      attach a throwaway managed database (ENGINES contract: user/db per
//         engine, network alias `db`) and resolve template.databaseEnv exactly
//         like engine/pipeline.ts does at deploy time
// compose materialise composeContent + generated SERVICE_* env, `compose up`,
//         probe the routed service port, `down -v`
function profileOf(template) {
  if (template.composeContent) return 'compose';
  if (template.dbEngine) return 'db';
  if (template.dockerSocket) return 'socket';
  return 'plain';
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function randomString(length) {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += ALNUM[b % ALNUM.length];
  return out;
}

const smokeEnv = JSON.parse(await readFile(new URL('./template-smoke-env.json', import.meta.url), 'utf8'));

const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
const network = `nd-template-smoke-${suffix}`;
const createdContainers = [];
const createdVolumes = [];
const composeProjects = [];
const results = [];

async function docker(dockerArgs, options = {}) {
  return exec('docker', dockerArgs, { timeout: options.timeout ?? 120_000, maxBuffer: 4 * 1024 * 1024 });
}

async function cleanup({ keepNetwork = false } = {}) {
  for (const project of composeProjects.splice(0).reverse()) {
    await docker(['compose', '-p', project, 'down', '-v', '--remove-orphans', '--timeout', '10']).catch(() => undefined);
  }
  for (const container of createdContainers.reverse()) {
    await docker(['rm', '-f', container]).catch(() => undefined);
  }
  for (const volume of createdVolumes.reverse()) {
    await docker(['volume', 'rm', volume]).catch(() => undefined);
  }
  createdContainers.length = 0;
  createdVolumes.length = 0;
  if (!keepNetwork) await docker(['network', 'rm', network]).catch(() => undefined);
}

async function pullIfNeeded(image) {
  const cached = await docker(['image', 'inspect', image]).then(() => true).catch(() => false);
  if (cached) return 'cached';
  await docker(['pull', image], { timeout: 900_000 });
  return 'pulled';
}

async function probePort(probeNetwork, ip, port) {
  return docker(['run', '--rm', '--network', probeNetwork, 'busybox:1.36', 'nc', '-z', '-w', '3', ip, String(port)], { timeout: 15_000 })
    .then(() => true).catch(() => false);
}

/** Wait for `running` + listening on template.port; throws with tail logs. */
async function waitListening(template, container, probeNetwork) {
  // Per-template override for slow cold starts (model-loading services).
  const deadline = Date.now() + (template.startTimeoutSeconds ?? timeoutSeconds) * 1000;
  while (Date.now() < deadline) {
    const { stdout: state } = await docker(['inspect', container, '--format', '{{.State.Status}}']);
    if (state.trim() !== 'running') {
      const { stdout: logs } = await docker(['logs', '--tail', '100', container]).catch(() => ({ stdout: '' }));
      throw new Error(`exited before readiness (${state.trim()}):\n${logs}`);
    }
    const { stdout: ip } = await docker(
      ['inspect', container, '--format', `{{with index .NetworkSettings.Networks "${probeNetwork}"}}{{.IPAddress}}{{end}}`],
    );
    if (ip.trim() && await probePort(probeNetwork, ip.trim(), template.port)) return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const { stdout: logs } = await docker(['logs', '--tail', '100', container]).catch(() => ({ stdout: '' }));
  throw new Error(`did not listen on port ${template.port} within ${timeoutSeconds}s:\n${logs}`);
}

function envArgs(template) {
  const out = [];
  for (const entry of template.env ?? []) {
    // A value of exactly `base64:` mints a Laravel-style APP_KEY
    // (prefix kept, 32 raw bytes behind it) instead of the generic hex.
    const value = entry.value === 'base64:'
      ? 'base64:' + randomBytes(32).toString('base64')
      : entry.secret ? randomBytes(24).toString('hex') : entry.value;
    out.push('-e', `${entry.key}=${value}`);
  }
  return out;
}

async function runPlainLike(template, container) {
  const runArgs = ['run', '-d', '--name', container, '--network', network, '--restart', 'no'];
  if (template.volumeMount) {
    const volume = `${container}-data`;
    await docker(['volume', 'create', volume]);
    createdVolumes.push(volume);
    runArgs.push('-v', `${volume}:${template.volumeMount}`);
  }
  runArgs.push(...envArgs(template));
  if (template.dockerSocket) runArgs.push('-v', '/var/run/docker.sock:/var/run/docker.sock:ro');
  runArgs.push(template.image, ...(template.cmd ?? []));
  await docker(runArgs, { timeout: 120_000 });
  await waitListening(template, container, network);
}

/** Mirror of ENGINES defaults (engine/database.ts) — same images, users, db names. */
async function startManagedDatabase(template, password) {
  const postgres = template.dbEngine === 'postgres';
  const mongo = template.dbEngine === 'mongo';
  const image = postgres ? 'postgres:18' : mongo ? 'mongo:7' : 'mysql:9.7';
  await pullIfNeeded(image);
  const container = `nd-smoke-${template.id}-db-${suffix}`.replace(/[^a-z0-9_.-]/g, '-');
  createdContainers.push(container);
  const env = postgres
    ? ['POSTGRES_USER=nine', `POSTGRES_PASSWORD=${password}`, 'POSTGRES_DB=app']
    : mongo
      ? ['MONGO_INITDB_DATABASE=app']
      : [`MYSQL_ROOT_PASSWORD=${password}`, `MYSQL_DATABASE=app`];
  await docker(['run', '-d', '--name', container, '--network', network, '--network-alias', 'db', '--restart', 'no',
    ...env.map((e) => ['-e', e]).flat(), image], { timeout: 120_000 });
  // Authenticated probe, not a bare ping: both entrypoints boot a temporary
  // server before init completes, and pg_isready/mysqladmin ping pass against
  // it long before the app database and final credentials exist.
  const ready = postgres
    ? ['exec', '-e', `PGPASSWORD=${password}`, container, 'psql', '-U', 'nine', '-d', 'app', '-c', 'SELECT 1']
    : mongo
      ? ['exec', container, 'mongosh', '--quiet', '--eval', 'db.runCommand({ ping: 1 })']
      : ['exec', container, 'mysql', '-uroot', `-p${password}`, '-e', 'USE app'];
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await docker(ready).then(() => true).catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error(`managed ${template.dbEngine} database did not become ready in 180s`);
}

/** Same mapping engine/pipeline.ts bakes at deploy time for databaseEnv rows. */
function resolveDatabaseEnv(template, password) {
  const postgres = template.dbEngine === 'postgres';
  const mongo = template.dbEngine === 'mongo';
  const port = postgres ? 5432 : mongo ? 27017 : 3306;
  const values = {
    url: postgres
      ? `postgres://nine:${password}@db:${port}/app`
      : mongo
        ? `mongodb://db:${port}/app`
        : `mysql://root:${password}@db:${port}/app`,
    host: 'db',
    hostPort: `db:${port}`,
    port: String(port),
    username: postgres ? 'nine' : 'root',
    password,
    database: 'app',
  };
  return Object.entries(template.databaseEnv ?? {}).flatMap(([key, source]) => ['-e', `${key}=${values[source] ?? ''}`]);
}

async function runDbTemplate(template, container) {
  const password = randomString(24);
  await pullIfNeeded(template.image);
  await startManagedDatabase(template, password);
  const runArgs = ['run', '-d', '--name', container, '--network', network, '--restart', 'no'];
  if (template.volumeMount) {
    const volume = `${container}-data`;
    await docker(['volume', 'create', volume]);
    createdVolumes.push(volume);
    runArgs.push('-v', `${volume}:${template.volumeMount}`);
  }
  runArgs.push(...envArgs(template), ...resolveDatabaseEnv(template, password), template.image, ...(template.cmd ?? []));
  await docker(runArgs, { timeout: 120_000 });
  await waitListening(template, container, network);
}

/** Same interpolation semantics as engine/magicVars.ts: SERVICE_* tokens get
 *  generated values, everything else is left to compose (defaults apply). */
async function runComposeTemplate(template, project, workDir) {
  const overrides = smokeEnv[canonical(template.id)] ?? {};
  const composeFile = join(workDir, 'docker-compose.yml');
  await writeFile(composeFile, template.composeContent, { mode: 0o600 });
  // The deploy-time resolver itself (built from engine/magicVars.ts), so a
  // HEX_/BASE64_ token has the shape the app expects and URL_/FQDN_ tokens are
  // real addresses; hand-rolled values passed apps that never validate them
  // and failed the ones that do.
  const { resolveStackEnvironment } = await import('../apps/server/dist/engine/magicVars.js');
  const resolved = resolveStackEnvironment(template.composeContent, {
    publicUrl: `https://${template.id.replace(/^coolify-/, '').replaceAll('_', '-')}.nd-smoke.test`,
  });
  const generated = Object.entries(resolved.values).filter(([, value]) => value !== '').map(([key, value]) => `${key}=${value}`);
  // `${VAR:?msg}` has no default: the wizard asks the user for it. Give it a
  // plausible value of the right shape so the stack itself is what gets tested.
  const required = [...new Set([...template.composeContent.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):\?/g)].map((m) => m[1]))]
    .filter((name) => !name.startsWith('SERVICE_') && !(name in overrides))
    .map((name) => `${name}=${/MAIL.*(FROM|ADDRESS)|EMAIL/.test(name) ? 'admin@example.com' : /URL/.test(name) ? 'https://smoke.nd-smoke.test' : `smoke${randomString(8)}`}`);
  // scripts/template-smoke-env.json: values a template needs that no generic
  // guess can supply (an enum such as MAIL_DRIVER). promote-templates.mjs ships
  // the same values as the template's env defaults, so what passed is what ships.
  const pinned = Object.entries(overrides).map(([key, value]) => `${key}=${value}`);
  await writeFile(join(workDir, '.env'), [...generated, ...required, ...pinned].join('\n'), { mode: 0o600 });
  await docker(['compose', '-p', project, '-f', composeFile, 'up', '-d', '--quiet-pull'], { timeout: 600_000 });
  const { stdout: net } = await docker(['network', 'ls', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Name}}']);
  const probeNetwork = net.trim().split('\n')[0];
  if (!probeNetwork) throw new Error('compose project network not found after up');
  const { stdout: cid } = await docker(['ps', '-q', '--filter', `label=com.docker.compose.project=${project}`, '--filter', `label=com.docker.compose.service=${template.composeService}`]);
  const container = cid.trim().split('\n')[0];
  if (!container) throw new Error(`routed service '${template.composeService}' is not running after up`);
  await waitListening(template, container, probeNetwork);
}

await docker(['pull', 'busybox:1.36'], { timeout: 300_000 }).catch(async () => {
  const cached = await docker(['image', 'inspect', 'busybox:1.36']).then(() => true).catch(() => false);
  if (!cached) throw new Error('busybox:1.36 unavailable — needed for port probes');
});

let done = 0;
// Written after every template so an interrupted batch keeps what it proved.
const saveResults = async () => {
  if (outPath) await writeFile(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), registryVersion: registry.version, results }, null, 2));
};
try {
  await docker(['network', 'create', network]);
  const workDir = await mkdtemp(join(tmpdir(), 'nd-smoke-'));
  for (const id of ids) {
    const template = byId.get(id);
    const profile = profileOf(template);
    const started = Date.now();
    done += 1;
    const prefix = `[${String(done).padStart(3, '0')}/${ids.length}] ${id} (${profile})`;
    try {
      if (profile === 'compose') {
        const project = `ndsmoke${suffix}${done}`;
        composeProjects.push(project);
        // An image still holding a ${VAR} cannot be pulled by name; compose pulls it.
        if (!template.image.includes('$')) await pullIfNeeded(template.image);
        await runComposeTemplate(template, project, workDir);
        composeProjects.splice(composeProjects.indexOf(project), 1);
        await docker(['compose', '-p', project, 'down', '-v', '--remove-orphans', '--timeout', '10']).catch(() => undefined);
      } else if (profile === 'db') {
        const container = `nd-smoke-${id.replace(/[^a-z0-9_.-]/g, '-')}-${suffix}`;
        createdContainers.push(container);
        await runDbTemplate(template, container);
        createdContainers.splice(createdContainers.indexOf(container), 1);
        await docker(['rm', '-f', container]).catch(() => undefined);
        const dbContainer = createdContainers.pop();
        if (dbContainer) await docker(['rm', '-f', dbContainer]).catch(() => undefined);
      } else {
        const container = `nd-smoke-${id.replace(/[^a-z0-9_.-]/g, '-')}-${suffix}`;
        createdContainers.push(container);
        await pullIfNeeded(template.image);
        await runPlainLike(template, container);
        createdContainers.splice(createdContainers.indexOf(container), 1);
        await docker(['rm', '-f', container]).catch(() => undefined);
      }
      const seconds = Math.round((Date.now() - started) / 1000);
      results.push({ id, profile, ok: true, seconds });
      await saveResults();
      process.stdout.write(`PASS ${prefix} ${seconds}s\n`);
    } catch (error) {
      const seconds = Math.round((Date.now() - started) / 1000);
      // compose prints one `level=warning` line per unset variable; they bury the error.
      const message = String(error instanceof Error ? error.message : error)
        .split('\n').filter((line) => !line.includes('level=warning')).slice(0, 25).join('\n');
      results.push({ id, profile, ok: false, seconds, error: message });
      await saveResults();
      // A failed stack must not keep running (holding ports and disk) for the rest of the batch.
      await cleanup({ keepNetwork: true });
      process.stdout.write(`FAIL ${prefix} ${seconds}s\n  ${message.split('\n')[0]}\n`);
    }
  }
} finally {
  await cleanup();
}

const failed = results.filter((r) => !r.ok);
process.stdout.write(`\n== ${results.length - failed.length}/${results.length} passed (${failed.length} failed) ==\n`);
for (const failure of failed) process.stdout.write(`FAIL ${failure.id} (${failure.profile}): ${failure.error.split('\n')[0]}\n`);
if (outPath) {
  await writeFile(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), registryVersion: registry.version, results }, null, 2));
  process.stdout.write(`results written to ${outPath}\n`);
}
if (failed.length > 0) process.exit(1);
