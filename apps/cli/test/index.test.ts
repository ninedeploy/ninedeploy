import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * index.ts runs `program.parseAsync().catch(...)` at module load and several
 * actions call `process.exit`, so the real commander would parse vitest's argv
 * and kill the worker. We mock 'commander' with a recording fake, stub
 * process.exit / process.argv, and drive each registered action directly.
 *
 * The config/logout actions use the module-level `loadConfig`/`saveConfig`
 * imports, which resolve to the mocked '../src/config.js' — asserting on those
 * mocks verifies the wiring and would have caught the previous ESM
 * `require()` crash (require is undefined under "type": "module").
 */

const h = vi.hoisted(() => {
  class FakeCommand {
    static instances: FakeCommand[] = [];
    static parseOverride: Promise<unknown> | null = null;

    cmdName = '';
    desc = '';
    opts: Record<string, unknown> = {};
    actionFn: ((...args: unknown[]) => unknown) | undefined;
    parseResult: Promise<unknown> = Promise.resolve();
    children: FakeCommand[] = [];

    constructor() {
      FakeCommand.instances.push(this);
    }

    name(n?: string) {
      if (n !== undefined) this.cmdName = n;
      return this;
    }

    description(d?: string) {
      if (d !== undefined) this.desc = d;
      return this;
    }

    version() {
      return this;
    }

    helpOption() {
      return this;
    }

    option(flags: string, opts?: unknown) {
      this.opts = { flags, opts };
      return this;
    }

    requiredOption(flags: string, opts?: unknown) {
      this.opts = { flags, opts, required: true };
      return this;
    }

    command(name: string) {
      const child = new FakeCommand();
      child.cmdName = name;
      this.children.push(child);
      return child;
    }

    alias() {
      return this;
    }

    action(fn: (...args: unknown[]) => unknown) {
      this.actionFn = fn;
      return this;
    }

    parseAsync() {
      return FakeCommand.parseOverride ?? this.parseResult;
    }
  }

  return {
    FakeCommand,
    exit: vi.fn(),
    getClient: vi.fn(),
    loadConfig: vi.fn(),
    saveConfig: vi.fn(),
    loginAction: vi.fn(),
    envList: vi.fn(), envSet: vi.fn(), envRemove: vi.fn(),
    domainsList: vi.fn(), domainsAdd: vi.fn(), domainsRemove: vi.fn(), domainsVerify: vi.fn(),
    volumesList: vi.fn(), volumesRemove: vi.fn(),
    volumeFilesList: vi.fn(), volumeFileRead: vi.fn(), volumeFileWrite: vi.fn(), volumeFileMkdir: vi.fn(), volumeFileDelete: vi.fn(),
    networksList: vi.fn(), networksCreate: vi.fn(), networksRemove: vi.fn(),
    sessionsList: vi.fn(), sessionsRevoke: vi.fn(),
    backupsList: vi.fn(), backupsCreate: vi.fn(), backupsRestore: vi.fn(),
    alertsList: vi.fn(), alertsCreate: vi.fn(), alertsRemove: vi.fn(),
    usersList: vi.fn(), activityList: vi.fn(),
    systemExport: vi.fn(), systemImport: vi.fn(), deploysWatch: vi.fn(),
    setupAction: vi.fn(),
    servicesList: vi.fn(),
    servicesCreate: vi.fn(),
    servicesGet: vi.fn(),
    servicesDeploy: vi.fn(),
    servicesLogs: vi.fn(),
    servicesLifecycle: vi.fn(),
    servicesLifecycleStatus: vi.fn(),
    servicesDelete: vi.fn(),
    servicesExport: vi.fn(),
    servicesCompose: vi.fn(),
    servicesInspect: vi.fn(),
    dbList: vi.fn(),
    dbCreate: vi.fn(),
    tplList: vi.fn(),
    tplDeploy: vi.fn(),
    deploysList: vi.fn(),
    deploysRollback: vi.fn(),
    deploysCancel: vi.fn(),
    deploysRemove: vi.fn(),
    tokenCreate: vi.fn(),
    tokenList: vi.fn(),
  systemInfo: vi.fn(),
  systemDashboard: vi.fn(),
  systemRotateKeys: vi.fn(),
  systemUpdateCheck: vi.fn(),
  usersResetLink: vi.fn(),
  banner: vi.fn(),
  pluginsList: vi.fn(),
  pluginsMarketplace: vi.fn(),
  pluginsInstall: vi.fn(),
  pluginsEnable: vi.fn(),
  pluginsDisable: vi.fn(),
  pluginsReload: vi.fn(),
  pluginsInspect: vi.fn(),
  pluginsUninstall: vi.fn(),
  configCenterList: vi.fn(),
  configCenterGet: vi.fn(),
  configCenterSet: vi.fn(),
  configCenterDelete: vi.fn(),
  demoSeed: vi.fn(),
  workspacesList: vi.fn(),
  workspacesGet: vi.fn(),
  workspacesCreate: vi.fn(),
  workspacesDelete: vi.fn(),
  workspacesLimits: vi.fn(),
  workspacesDefaultLimits: vi.fn(),
  workspacesUsage: vi.fn(),
  housekeepingPrune: vi.fn(),
  positiveIntOption: vi.fn((_max: number) => (v: string) => Number(v)),
  nonNegativeIntOption: vi.fn((_max: number) => (v: string) => Number(v)),
  serverStartAction: vi.fn(),
  serverStopAction: vi.fn(),
  serverStatusAction: vi.fn(),
  serverLogsAction: vi.fn(),
  doctorAction: vi.fn(),
  firewallStatus: vi.fn(),
  firewallToggle: vi.fn(),
  firewallAddRule: vi.fn(),
  firewallDeleteRule: vi.fn(),
  firewallApplyRecommended: vi.fn(),
  manifestInit: vi.fn(),
  manifestValidate: vi.fn(),
  manifestShow: vi.fn(),
  manifestApply: vi.fn(),
  metricsShow: vi.fn(),
  metricsFlush: vi.fn(),
  buildCacheStats: vi.fn(),
  brandingGet: vi.fn(),
  brandingSet: vi.fn(),
  egressList: vi.fn(),
  egressSet: vi.fn(),
  egressClear: vi.fn(),
  ssoList: vi.fn(),
  ssoAdd: vi.fn(),
  ssoRemove: vi.fn(),
  };
});

vi.mock('commander', () => ({ Command: h.FakeCommand }));
vi.mock('../src/client.js', () => ({ getClient: h.getClient }));
vi.mock('../src/config.js', () => ({ loadConfig: h.loadConfig, saveConfig: h.saveConfig }));
vi.mock('../src/commands/login.js', () => ({ loginAction: h.loginAction }));
vi.mock('../src/commands/volumeFiles.js', () => ({ volumeFilesList:h.volumeFilesList,volumeFileRead:h.volumeFileRead,volumeFileWrite:h.volumeFileWrite,volumeFileMkdir:h.volumeFileMkdir,volumeFileDelete:h.volumeFileDelete }));
vi.mock('../src/commands/setup.js', () => ({ setupAction: h.setupAction }));
vi.mock('../src/commands/doctor.js', () => ({ doctorAction: h.doctorAction }));
vi.mock('../src/commands/firewall.js', () => ({
  firewallStatus: h.firewallStatus,
  firewallToggle: h.firewallToggle,
  firewallAddRule: h.firewallAddRule,
  firewallDeleteRule: h.firewallDeleteRule,
  firewallApplyRecommended: h.firewallApplyRecommended,
}));
vi.mock('../src/commands/manifest.js', () => ({
  manifestInit: h.manifestInit,
  manifestValidate: h.manifestValidate,
  manifestShow: h.manifestShow,
  manifestApply: h.manifestApply,
}));
vi.mock('../src/commands/metrics.js', () => ({
  metricsShow: h.metricsShow,
  metricsFlush: h.metricsFlush,
}));
vi.mock('../src/commands/buildCache.js', () => ({
  buildCacheStats: h.buildCacheStats,
}));
vi.mock('../src/commands/branding.js', () => ({
  brandingGet: h.brandingGet,
  brandingSet: h.brandingSet,
}));
vi.mock('../src/commands/egress.js', () => ({
  egressList: h.egressList,
  egressSet: h.egressSet,
  egressClear: h.egressClear,
}));
vi.mock('../src/commands/sso.js', () => ({
  ssoList: h.ssoList,
  ssoAdd: h.ssoAdd,
  ssoRemove: h.ssoRemove,
}));
vi.mock('../src/commands/demo.js', () => ({ demoSeed: h.demoSeed }));
vi.mock('../src/commands/server.js', () => ({
  serverStartAction: h.serverStartAction,
  serverStopAction: h.serverStopAction,
  serverStatusAction: h.serverStatusAction,
  serverLogsAction: h.serverLogsAction,
}));
vi.mock('../src/commands/workspaces.js', async (importOriginal) => ({
  // The --cpu parser is the module's own; the commands are the fakes.
  ...(await importOriginal<typeof import('../src/commands/workspaces.js')>()),
  workspacesList: h.workspacesList,
  workspacesGet: h.workspacesGet,
  workspacesCreate: h.workspacesCreate,
  workspacesDelete: h.workspacesDelete,
  workspacesLimits: h.workspacesLimits,
  workspacesDefaultLimits: h.workspacesDefaultLimits,
  workspacesUsage: h.workspacesUsage,
}));
// 0.16.8: uptime.ts loads the @ninedeploy/schemas runtime (zod); transforming it
// here pushed this registration test past its timeout. Exercised by test/uptime.test.ts.
vi.mock('../src/commands/uptime.js', () => ({
  monitorsAdd: vi.fn(), monitorsCheck: vi.fn(), monitorsList: vi.fn(), monitorsRemove: vi.fn(),
  monitorsSetEnabled: vi.fn(), monitorsShow: vi.fn(),
  statusPagesAdd: vi.fn(), statusPagesList: vi.fn(), statusPagesNotice: vi.fn(), statusPagesRemove: vi.fn(),
  statusPagesSetPublished: vi.fn(),
}));
// 0.16.9: canary.ts loads the schemas runtime too. Exercised by test/canary.test.ts.
vi.mock('../src/commands/canary.js', () => ({
  canaryOff: vi.fn(), canaryPromote: vi.fn(), canarySet: vi.fn(), canaryShow: vi.fn(),
}));
// 0.16.10: autoscale.ts loads the schemas runtime too. Exercised by test/autoscale.test.ts.
vi.mock('../src/commands/autoscale.js', () => ({
  autoscaleOff: vi.fn(), autoscaleSet: vi.fn(), autoscaleShow: vi.fn(),
}));
// 0.16.11: sleep.ts loads the schemas runtime too. Exercised by test/sleep.test.ts.
vi.mock('../src/commands/sleep.js', () => ({
  sleepNow: vi.fn(), sleepOff: vi.fn(), sleepSet: vi.fn(), sleepShow: vi.fn(), sleepWake: vi.fn(),
}));
// 0.16.12: previews.ts resolves services through uptime.ts. Exercised by test/previews.test.ts.
vi.mock('../src/commands/previews.js', () => ({ previewsDatabaseCopies: vi.fn(), previewsForks: vi.fn(), previewsShow: vi.fn() }));
// 0.16.13: exercised by test/approvals.test.ts.
vi.mock('../src/commands/aiLogs.js', () => ({ logsAnalyze: vi.fn() }));
vi.mock('../src/commands/aiDiagnose.js', () => ({ deploysDiagnose: vi.fn() }));
vi.mock('../src/commands/approvals.js', () => ({ approvalsDecide: vi.fn(), approvalsList: vi.fn(), lanesList: vi.fn(), lanesSwitch: vi.fn() }));
vi.mock('../src/commands/housekeeping.js', () => ({
  housekeepingPrune: h.housekeepingPrune,
  positiveIntOption: h.positiveIntOption,
  nonNegativeIntOption: h.nonNegativeIntOption,
}));
vi.mock('../src/commands/services.js', () => ({
  servicesCreate: h.servicesCreate,
  servicesDelete: h.servicesDelete,
  servicesDeploy: h.servicesDeploy,
  servicesExport: h.servicesExport,
  servicesGet: h.servicesGet,
  servicesLifecycle: h.servicesLifecycle,
  servicesLifecycleStatus: h.servicesLifecycleStatus,
  servicesList: h.servicesList,
  servicesLogs: h.servicesLogs,
  servicesCompose: h.servicesCompose,
  servicesInspect: h.servicesInspect,
}));
vi.mock('../src/commands/misc.js', () => ({
  dbCreate: h.dbCreate,
  dbList: h.dbList,
  deploysList: h.deploysList,
  deploysRollback: h.deploysRollback,
  deploysCancel: h.deploysCancel,
  deploysRemove: h.deploysRemove,
  systemDashboard: h.systemDashboard,
  systemRotateKeys: h.systemRotateKeys,
  systemInfo: h.systemInfo,
  systemUpdateCheck: h.systemUpdateCheck,
  tplDeploy: h.tplDeploy,
  tplList: h.tplList,
  tokenCreate: h.tokenCreate,
  tokenList: h.tokenList,
}));
vi.mock('../src/commands/plugins.js', () => ({
  pluginsList: h.pluginsList,
  pluginsMarketplace: h.pluginsMarketplace,
  pluginsInstall: h.pluginsInstall,
  pluginsEnable: h.pluginsEnable,
  pluginsDisable: h.pluginsDisable,
  pluginsReload: h.pluginsReload,
  pluginsInspect: h.pluginsInspect,
  pluginsUninstall: h.pluginsUninstall,
}));
vi.mock('../src/commands/configCenter.js', () => ({
  configCenterList: h.configCenterList,
  configCenterGet: h.configCenterGet,
  configCenterSet: h.configCenterSet,
  configCenterDelete: h.configCenterDelete,
}));
vi.mock('../src/commands/manage.js', () => ({
  activityList: h.activityList,
  alertsCreate: h.alertsCreate,
  alertsList: h.alertsList,
  alertsRemove: h.alertsRemove,
  backupsCreate: h.backupsCreate,
  backupsList: h.backupsList,
  backupsRestore: h.backupsRestore,
  deploysWatch: h.deploysWatch,
  domainsAdd: h.domainsAdd,
  domainsList: h.domainsList,
  domainsRemove: h.domainsRemove,
  domainsVerify: h.domainsVerify,
  envList: h.envList,
  envRemove: h.envRemove,
  envSet: h.envSet,
  systemExport: h.systemExport,
  systemImport: h.systemImport,
  usersList: h.usersList,
  usersResetLink: h.usersResetLink,
  volumesList: h.volumesList,
  networksList: h.networksList,
  networksCreate: h.networksCreate,
  networksRemove: h.networksRemove,
  sessionsList: h.sessionsList,
  sessionsRevoke: h.sessionsRevoke,
  volumesRemove: h.volumesRemove,
}));
vi.mock('../src/lib/format.js', async () => {
  // Preserve the real implementation for every helper the
  // sibling unit tests (certificates, communityTemplates)
  // expect to call through to. Only `banner` is overridden
  // here — the smoke test asserts on it. `vi.importActual`
  // inside a hoisted `vi.mock` factory resolves to the
  // unmocked module, not the previously-installed per-worker
  // mock, so running this file alongside its siblings no
  // longer steals the format.js surface from them.
  const actual = await vi.importActual<typeof import('../src/lib/format.js')>(
    '../src/lib/format.js',
  );
  return { ...actual, banner: h.banner };
});

// ── helpers ─────────────────────────────────────────────────────────────────

let argvBackup: string[];

beforeEach(() => {
  vi.resetModules();
  h.FakeCommand.instances.length = 0;
  h.FakeCommand.parseOverride = null;
  vi.clearAllMocks();

  argvBackup = process.argv;
  // A normal CLI invocation: node + script + at least one argument.
  process.argv = ['/usr/bin/node', '/app/dist/index.js', 'some', 'args'];

  vi.spyOn(process, 'exit').mockImplementation(h.exit);
  h.loadConfig.mockReturnValue({ baseUrl: 'http://localhost:3000' });
  h.getClient.mockReturnValue({ auth: { me: vi.fn(), tokens: { create: vi.fn(), list: vi.fn() } } });
});

afterEach(() => {
  process.argv = argvBackup;
  vi.restoreAllMocks();
});

async function loadIndex() {
  return await import('../src/index.js');
}

function rootCommand() {
  const root = h.FakeCommand.instances[0];
  if (!root) throw new Error('index.ts did not construct a Command');
  return root;
}

function findCommand(name: string) {
  const cmd = rootCommand().children.find((c) => c.cmdName === name);
  if (!cmd) throw new Error(`command not registered: ${name}`);
  return cmd;
}

describe('program registration', () => {
  it('registers the CLI with name, description, and all subcommands', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();

    const root = rootCommand();
    expect(root.cmdName).toBe('ninedeploy');
    expect(root.desc).toContain('NineDeploy');
    expect(root.children.map((c) => c.cmdName)).toEqual([
      'init', 'setup', 'login', 'logout', 'whoami', 'config',
      'services', 'databases', 'templates', 'deploys', 'token', 'system',
      'env', 'domains', 'config-preset', 'metrics', 'log-drains', 'build-cache', 'branding',
      'ips', 'egress', 'import', 'sso',
      'volumes', 'networks', 'sessions', 'backups', 'alerts',
      'notifications', 'users',
      'reset-link <idOrEmail>', 'activity', 'plugins', 'config-center', 'workspaces',
      'images', 'demo', 'server',
      'logs', 'email-templates', 'certificates', 'proxy', 'secrets',
      'terminals', 'terminal', 'tunnel', 'traffic', 'access',
      // 0.16 T8: remote nodes and Swarm.
      'servers', 'swarm',
      // 0.16.8: uptime monitors and status pages.
      'monitors', 'status-pages',
      // 0.16.9: canary releases.
      'canary',
      // 0.16.10: autoscaling.
      'autoscale',
      // 0.16.11: scale to zero.
      'sleep',
      // 0.16.12: PR preview settings (database copies).
      'previews',
      // 0.16.13: protected lanes and deploy approvals.
      'lanes',
      'approvals',
      // R5: CI jobs on enrolled runners.
      'ci',
      'doctor',
      'sources', 'github-app', 'deploy', 'webhooks', 'firewall', 'manifest',
      // N16: the inventory of every secret the panel issued.
      'credentials',
    ]);
    expect(findCommand('server').children).toHaveLength(4);
    // 0.13: + `services github <id>`.
    // 0.16 T8: + `services placement|transfers|swarm <id>`.
    // Ordered node command status and same-command retry.
    expect(findCommand('services').children).toHaveLength(21);
    expect(findCommand('services').children.find(c => c.cmdName === 'lifecycle <id>')?.opts.flags).toBe('--retry');
    // 0.14: + public-access, import, imports. R3: + pitr. O2: + upgrade. N12: + version, standby.
    expect(findCommand('databases').children).toHaveLength(11);
    expect(findCommand('templates').children).toHaveLength(4);
    // 0.16.16: + `deploys diagnose`.
    expect(findCommand('deploys').children).toHaveLength(7);
    expect(findCommand('token').children).toHaveLength(2);
    // 0.12: + `panel-backup` (status / set / now / list / decrypt).
    expect(findCommand('system').children).toHaveLength(8);
    // N17: `limits`, `usage`, then `default-limits`.
    expect(findCommand('workspaces').children).toHaveLength(7);
    expect(findCommand('env').children).toHaveLength(3);
    expect(findCommand('domains').children).toHaveLength(9);
    // Inventory/create/remove and five explicit-host file commands.
    expect(findCommand('volumes').children).toHaveLength(8);
    expect(findCommand('backups').children).toHaveLength(5);
    expect(findCommand('alerts').children).toHaveLength(3);
    expect(findCommand('plugins').children).toHaveLength(9);
    expect(findCommand('config-center').children).toHaveLength(4);
    expect(findCommand('demo').children).toHaveLength(1);
    expect(findCommand('firewall').children).toHaveLength(7);
    expect(findCommand('manifest').children).toHaveLength(4);
    expect(findCommand('config-preset').children).toHaveLength(5);
    expect(findCommand('metrics').children).toHaveLength(4);
    expect(findCommand('log-drains').children).toHaveLength(3);
    expect(findCommand('build-cache').children).toHaveLength(1);
    expect(findCommand('branding').children).toHaveLength(2);
    expect(findCommand('egress').children).toHaveLength(3);
    expect(findCommand('import').children.map((c) => c.cmdName)).toEqual(['plan <source>', 'apply <plan>', 'data <plan>', 'cutover <plan>']);
    expect(findCommand('sso').children).toHaveLength(3);
    // 0.12 panel backup: `system panel-backup` + 5 subcommands.
    // 0.13: + `services github` and `github-app` with 6 subcommands.
    // 0.14: + 3 database commands, `certificates custom` (5), `proxy config` (6), `secrets providers` (7).
    // 0.15: + `terminals` (3), `terminal` (4), `traffic` (3), `access` (grants 4 + me).
    // 0.16 T8: + 3 service commands, `volumes create`, `servers` (2), `swarm` (6), `sources allow-on-nodes`; 0.15.8: + `sources pin-host-keys`, `reset-host-keys`, `host-keys`.
    // 0.16.1: + `deploy up`.
    // 0.16.8: + `monitors` (7) and `status-pages` (6).
    // 0.16.9: + `canary` (4).
    // 0.16.10: + `autoscale` (3).
    // 0.16.11: + `sleep` (5).
    // 0.16.12: + `previews` (2).
    // 0.16.13: + `lanes` (3) and `approvals` (3).
    // 0.16.14: + `previews forks`.
    // 0.16.15: + `logs analyze`.
    // 0.16.16: + `deploys diagnose`.
    // Resource monitoring: settings/configure plus log-drains and its three actions.
    // Node volume files: list, read, write, mkdir, delete-file.
    // G5.8: tunnel + tunnel db + tunnel service.
    // R5: `ci` with `runners` (3) and 7 more.
    // R3: `databases pitr` with status, enable, disable, base-backup, recover and recoveries.
    // A1: `import` with `plan <source>`.
    // O2: `databases upgrade` with status, start, rollback and finalize.
    // N12: `databases version` with show and set; `databases standby` with status, create, auto-failover, sync, waits, remove, promote, finalize and rewind.
    // N16: `credentials` with `list` and `revoke`.
    // N17: `workspaces limits`, then `workspaces usage`.
    expect(h.FakeCommand.instances).toHaveLength(378);
    expect(findCommand('credentials').children.map((c) => c.cmdName)).toEqual(['list', 'revoke <kind> <id>']);
    expect(findCommand('ci').children.map((c) => c.cmdName)).toEqual([
      'runners', 'pipeline <service>', 'set <service> <file>', 'jobs <service>', 'run <service>', 'log <service> <job>', 'approve <service> <job>', 'cancel <service> <job>',
    ]);
    expect(findCommand('monitors').children.map((c) => c.cmdName)).toEqual([
      'list', 'add <name> <target>', 'show <id>', 'check <id>', 'pause <id>', 'resume <id>', 'rm <id>',
    ]);
    expect(findCommand('status-pages').children.map((c) => c.cmdName)).toEqual([
      'list', 'add <slug> <title>', 'publish <id>', 'unpublish <id>', 'notice <id> [text]', 'rm <id>',
    ]);
    expect(findCommand('canary').children.map((c) => c.cmdName)).toEqual([
      'show <service>', 'set <service>', 'off <service>', 'promote <service>',
    ]);
    expect(findCommand('autoscale').children.map((c) => c.cmdName)).toEqual([
      'show <service>', 'set <service>', 'off <service>',
    ]);
    expect(findCommand('sleep').children.map((c) => c.cmdName)).toEqual([
      'show <service>', 'set <service> <minutes>', 'off <service>', 'now <service>', 'wake <service>',
    ]);
    expect(findCommand('previews').children.map((c) => c.cmdName)).toEqual([
      'show <service>', 'database-copies <service> <onOff>', 'forks <service> <onOff>',
    ]);
    expect(findCommand('lanes').children.map((c) => c.cmdName)).toEqual([
      'list', 'protect <lane> <onOff>', 'require-approval <lane> <onOff>',
    ]);
    expect(findCommand('approvals').children.map((c) => c.cmdName)).toEqual([
      'list', 'approve <service>', 'reject <service>',
    ]);
    expect(findCommand('servers').children).toHaveLength(2);
    expect(findCommand('swarm').children).toHaveLength(6);
    expect(findCommand('terminals').children).toHaveLength(3);
    expect(findCommand('terminal').children).toHaveLength(4);
    expect(findCommand('traffic').children).toHaveLength(3);
    expect(findCommand('access').children).toHaveLength(2);
    expect(findCommand('certificates').children).toHaveLength(3);
    expect(findCommand('proxy').children).toHaveLength(1);
    expect(findCommand('secrets').children).toHaveLength(1);
    expect(findCommand('github-app').children).toHaveLength(6);
    // sanity: every new command we added has at least the subcommands it owns
    expect(findCommand('sources').children.length).toBeGreaterThanOrEqual(6);
    expect(findCommand('deploy').children.length).toBeGreaterThanOrEqual(1);
    expect(findCommand('webhooks').children.length).toBeGreaterThanOrEqual(4);
    // argv length > 2 → no banner, no exit
    expect(h.banner).not.toHaveBeenCalled();
    expect(h.exit).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('shows the quick-start banner when invoked without arguments', async () => {
    process.argv = ['/usr/bin/node', '/app/dist/index.js'];
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();

    expect(h.banner).toHaveBeenCalledOnce();
    const lines = logSpy.mock.calls.map((call) => call[0]).join('\n');
    expect(lines).toContain('Quick start');
    expect(lines).toContain('Browse templates');
    expect(lines).toContain('Deploy a service');
    expect(lines).toContain('View dashboard');
    expect(lines).toContain('Full help');
    expect(h.exit).toHaveBeenCalledWith(0);
  });
});

describe('parseAsync failure handling', () => {
  it('prints the error message and exits when parsing fails with an Error', async () => {
    h.FakeCommand.parseOverride = Promise.reject(new Error('bad option'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await loadIndex();

    await vi.waitFor(() => expect(h.exit).toHaveBeenCalledWith(1));
    expect(errorSpy).toHaveBeenCalledWith('\n  ✗ bad option\n');
  });

  it('prints the raw value when parsing fails with a non-Error', async () => {
    h.FakeCommand.parseOverride = Promise.reject('oops');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await loadIndex();

    await vi.waitFor(() => expect(h.exit).toHaveBeenCalledWith(1));
    expect(errorSpy).toHaveBeenCalledWith('oops');
  });
});

describe('whoami action', () => {
  it('prints a hint and exits when not logged in', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://localhost:3000' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('whoami').actionFn!();

    expect(logSpy).toHaveBeenCalledWith('  Not logged in. Run `ninedeploy login`.');
    expect(h.exit).toHaveBeenCalledWith(1);
  });

  it('prints the authenticated user and server', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({
      auth: { me: vi.fn().mockResolvedValue({ email: 'a@b.com', isOperator: true }) },
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('whoami').actionFn!();

    expect(logSpy).toHaveBeenCalledWith('  a@b.com  (operator)  @  http://srv:3000');

    // And the member label for a session without an operator seat.
    h.getClient.mockReturnValue({
      auth: { me: vi.fn().mockResolvedValue({ email: 'dev@b.com', isOperator: false }) },
    });
    await findCommand('whoami').actionFn!();
    expect(logSpy).toHaveBeenCalledWith('  dev@b.com  (member)  @  http://srv:3000');
    expect(h.exit).not.toHaveBeenCalled();
  });

  it('surfaces the underlying error when auth fails', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({
      auth: { me: vi.fn().mockRejectedValue(new Error('401')) },
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('whoami').actionFn!();

    // The failure is no longer misreported as a pure "token expired" — the
    // real error travels with guidance to re-login if it was an expiry.
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('401'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('ninedeploy login'));
    expect(h.exit).toHaveBeenCalledWith(1);
  });
});

describe('manifest actions', () => {
  it('drives init, validate, show and apply against the current directory', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({});
    await loadIndex();
    const children = findCommand('manifest').children;

    await children.find((c) => c.cmdName === 'init')!.actionFn!();
    expect(h.manifestInit).toHaveBeenCalledWith(process.cwd());

    await children.find((c) => c.cmdName === 'validate')!.actionFn!();
    expect(h.manifestValidate).toHaveBeenCalledWith(process.cwd());

    await children.find((c) => c.cmdName === 'show')!.actionFn!();
    expect(h.manifestShow).toHaveBeenCalledWith(process.cwd());

    // The serviceId arrives as a string from commander and must be coerced.
    await children.find((c) => c.cmdName === 'apply <serviceId>')!.actionFn!('12');
    expect(h.manifestApply).toHaveBeenCalledWith(expect.anything(), process.cwd(), 12);
  });
});

describe('networks / sessions actions', () => {
  it('drives the networks create action (overlay + default driver)', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({});
    await loadIndex();
    const children = findCommand('networks').children;
    const createAction = children.find((c) => c.cmdName === 'create <name> [driver]')!.actionFn!;
    await createAction('net-x', 'overlay');
    await createAction('net-y', undefined);
    expect(h.networksCreate).toHaveBeenNthCalledWith(1, expect.anything(), 'net-x', 'overlay');
    expect(h.networksCreate).toHaveBeenNthCalledWith(2, expect.anything(), 'net-y', 'bridge');
  });

  it('drives the networks list and rm actions', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({});
    await loadIndex();
    const children = findCommand('networks').children;
    await children.find((c) => c.cmdName === 'list')!.actionFn!({ server: '3' });
    expect(h.networksList).toHaveBeenCalledWith(expect.anything(), { server: '3' });
    await children.find((c) => c.cmdName === 'rm <name>')!.actionFn!('net-x');
    expect(h.networksRemove).toHaveBeenCalledWith(expect.anything(), 'net-x');
  });

  it('drives the sessions list and revoke actions', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({});
    await loadIndex();
    const children = findCommand('sessions').children;
    await children.find((c) => c.cmdName === 'list')!.actionFn!();
    expect(h.sessionsList).toHaveBeenCalledWith(expect.anything());
    await children.find((c) => c.cmdName === 'revoke <id>')!.actionFn!('4');
    expect(h.sessionsRevoke).toHaveBeenCalledWith(expect.anything(), '4');
  });
});

describe('config action', () => {
  it('clears credentials when the server URL changes (tokens are issuer-scoped)', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://old:3000', token: 'tok', refreshToken: 'rfr' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('config').actionFn!({ server: 'http://new:3000' });

    // The refresh token must NOT ride along to a different server — replaying
    // server A's credentials at B is exactly the leak this guard closes.
    expect(h.saveConfig).toHaveBeenCalledWith({
      baseUrl: 'http://new:3000',
      token: undefined,
      refreshToken: undefined,
    });
    expect(logSpy).toHaveBeenCalledWith('  ✓ Server set to http://new:3000');
  });

  it('keeps credentials when the server URL is unchanged', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://old:3000', token: 'tok', refreshToken: 'rfr' });
    const _logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('config').actionFn!({ server: 'http://old:3000' });

    expect(h.saveConfig).toHaveBeenCalledWith({
      baseUrl: 'http://old:3000',
      token: 'tok',
      refreshToken: 'rfr',
    });
  });

  it('shows the current server and token state', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('config').actionFn!({});

    expect(logSpy).toHaveBeenCalledWith('  Server:  http://srv:3000');
    expect(logSpy).toHaveBeenCalledWith('  Token:   ✓ configured');
    expect(h.saveConfig).not.toHaveBeenCalled();
  });

  it('reports a missing token', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('config').actionFn!({});

    expect(logSpy).toHaveBeenCalledWith('  Server:  http://srv:3000');
    expect(logSpy).toHaveBeenCalledWith('  Token:   ✗ not set');
    expect(h.saveConfig).not.toHaveBeenCalled();
  });

  it('re-consults loadConfig after config --server (no module-scope memoization)', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://old:3000', token: 'tok' });
    h.getClient.mockReturnValue({
      auth: { me: vi.fn().mockResolvedValue({ email: 'a@b.com', isOperator: true }) },
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('config').actionFn!({ server: 'http://new:3000' });
    // Simulate the persisted config being read back: every action must re-read
    // loadConfig rather than trust a module-scope cache of the old value.
    h.loadConfig.mockReturnValue({ baseUrl: 'http://new:3000', token: 'tok' });
    await findCommand('whoami').actionFn!();

    // config (for the token) + whoami each consult loadConfig exactly once.
    expect(h.loadConfig).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledWith('  a@b.com  (operator)  @  http://new:3000');
  });
});

// r554: the prune flags must go through the validating parser, not Number().
describe('images prune flag wiring', () => {
  it('registers --keep-last / --older-than with the bounded integer parser', async () => {
    await loadIndex();
    expect(h.positiveIntOption).toHaveBeenCalledWith(1000);
    expect(h.positiveIntOption).toHaveBeenCalledWith(8760);
  });
});

// N17: a limit flag accepts 0 (no limit) and goes through the same kind of parser.
describe('workspace limits flag wiring', () => {
  it('registers the three limit flags with the bounded integer parser', async () => {
    await loadIndex();
    expect(h.nonNegativeIntOption).toHaveBeenCalledWith(1_000_000);
    expect(h.nonNegativeIntOption).toHaveBeenCalledWith(64);
  });

  it('registers the budget flags on both commands', async () => {
    await loadIndex();
    const workspaces = findCommand('workspaces');
    // The fake keeps the last option a command registered: the volume storage budget on `limits`, after the backup one.
    // (`default-limits` takes them too; its last option is the switch, checked below.)
    expect(workspaces.children.find((c) => c.cmdName === 'limits <id>')!.opts).toEqual({
      flags: '--volume-storage <mb>',
      opts: 'Set the volume storage budget in megabytes (0 = no budget; soft — the Doctor reports a workspace over it)',
    });
    expect(h.nonNegativeIntOption).toHaveBeenCalledWith(4_194_304_000);
  });

  it('registers the switch of `default-limits` after its budget flags', async () => {
    await loadIndex();
    const workspaces = findCommand('workspaces');
    // The fake keeps the last option registered: on `default-limits` that is the switch that turns the requirement off.
    expect(workspaces.children.find((c) => c.cmdName === 'default-limits')!.opts).toEqual({
      flags: '--allow-no-workspace',
      opts: 'Allow a resource outside every workspace again',
    });
  });

  it('registers --deployment on `services logs`', async () => {
    await loadIndex();
    const services = findCommand('services');
    // The fake keeps the last option registered: on `logs` that is the past deployment whose kept logs are read.
    expect(services.children.find((c) => c.cmdName === 'logs <id>')!.opts).toEqual({
      flags: '--deployment <id>',
      opts: 'Read the runtime logs kept of this past deployment (not the running container)',
    });
  });
});

describe('logout action', () => {
  // r551: logout revokes ONLY the CLI's own session (`current` row) — the old
  // `auth.logout()` bumped tokenVersion and signed every browser out too.
  it('revokes only the current session and clears stored credentials', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok', refreshToken: 'rt' });
    const logout = vi.fn();
    const list = vi.fn().mockResolvedValue([
      { id: 4, current: false },
      { id: 9, current: true },
    ]);
    const revoke = vi.fn().mockResolvedValue({ ok: true });
    h.getClient.mockReturnValue({ auth: { logout, sessions: { list, revoke } } });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('logout').actionFn!();

    expect(revoke).toHaveBeenCalledWith(9);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(logout).not.toHaveBeenCalled();
    expect(h.saveConfig).toHaveBeenCalledWith({ baseUrl: 'http://srv:3000' });
    expect(logSpy).toHaveBeenCalledWith('  ✓ Signed out (local credentials cleared).');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Revoked this CLI session (#9)'));
  });

  it('revokes nothing server-side when the credential is not a login session', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'nd_apitoken' });
    const revoke = vi.fn();
    h.getClient.mockReturnValue({ auth: { sessions: { list: vi.fn().mockResolvedValue([{ id: 1, current: false }]), revoke } } });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('logout').actionFn!();

    expect(revoke).not.toHaveBeenCalled();
    expect(h.saveConfig).toHaveBeenCalledWith({ baseUrl: 'http://srv:3000' });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('not a login session'));
  });

  it('still signs out locally (and says so) when the server is unreachable', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({ auth: { sessions: { list: vi.fn().mockRejectedValue(new Error('down')) } } });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('logout').actionFn!();

    expect(h.saveConfig).toHaveBeenCalledWith({ baseUrl: 'http://srv:3000' });
    expect(logSpy).toHaveBeenCalledWith('  ✓ Signed out (local credentials cleared).');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Could not revoke the session on the server (down)'));
  });

  it('stringifies non-Error revoke failures', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', refreshToken: 'rt' });
    h.getClient.mockReturnValue({ auth: { sessions: { list: vi.fn().mockRejectedValue('nope') } } });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('logout').actionFn!();

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('(nope)'));
  });

  it('skips the server revoke when no credentials are stored', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000' });
    const getClient = h.getClient;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await loadIndex();
    await findCommand('logout').actionFn!();
    expect(getClient).not.toHaveBeenCalled();
    expect(h.saveConfig).toHaveBeenCalledWith({ baseUrl: 'http://srv:3000' });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('nothing to revoke'));
  });

  it('stringifies non-Error whoami failures', async () => {
    h.loadConfig.mockReturnValue({ baseUrl: 'http://srv:3000', token: 'tok' });
    h.getClient.mockReturnValue({
      auth: { me: vi.fn().mockRejectedValue('plain failure') },
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await loadIndex();
    await findCommand('whoami').actionFn!();

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('plain failure'));
    expect(h.exit).toHaveBeenCalledWith(1);
  });
});

describe('delegating actions', () => {
  it('setup and login delegate to their action modules', async () => {
    await loadIndex();

    await findCommand('setup').actionFn!();
    await findCommand('login').actionFn!();

    expect(h.setupAction).toHaveBeenCalledOnce();
    expect(h.loginAction).toHaveBeenCalledOnce();
  });

  it('wires every services subcommand to the client', async () => {
    const client = { fake: true };
    h.getClient.mockReturnValue(client);

    await loadIndex();
    const services = findCommand('services');
    const cmds = new Map(services.children.map((c) => [c.cmdName, c]));

    await cmds.get('list')!.actionFn!();
    expect(h.servicesList).toHaveBeenCalledWith(client);

    await cmds.get('create')!.actionFn!();
    expect(h.servicesCreate).toHaveBeenCalledWith(client);

    await cmds.get('get <id>')!.actionFn!('17');
    expect(h.servicesGet).toHaveBeenCalledWith(client, '17');

    await cmds.get('deploy <id>')!.actionFn!('3');
    expect(h.servicesDeploy).toHaveBeenCalledWith(client, '3');

    await cmds.get('logs <id>')!.actionFn!('9', { tail: '100', grep: 'err' });
    expect(h.servicesLogs).toHaveBeenCalledWith(client, '9', { tail: '100', grep: 'err' });

    await cmds.get('stop <id>')!.actionFn!('1');
    expect(h.servicesLifecycle).toHaveBeenCalledWith(client, 'stop', '1');

    await cmds.get('start <id>')!.actionFn!('2');
    expect(h.servicesLifecycle).toHaveBeenCalledWith(client, 'start', '2');

    await cmds.get('restart <id>')!.actionFn!('4');
    expect(h.servicesLifecycle).toHaveBeenCalledWith(client, 'restart', '4');

    await cmds.get('lifecycle <id>')!.actionFn!('12', { retry: true });
    expect(h.servicesLifecycleStatus).toHaveBeenCalledWith(client, '12', { retry: true });

    await cmds.get('delete <id>')!.actionFn!('5');
    expect(h.servicesDelete).toHaveBeenCalledWith(client, '5');

    await cmds.get('export <id>')!.actionFn!('6');
    expect(h.servicesExport).toHaveBeenCalledWith(client, '6');

    await cmds.get('compose <id>')!.actionFn!('7');
    expect(h.servicesCompose).toHaveBeenCalledWith(client, '7');

    await cmds.get('inspect <id>')!.actionFn!('8');
    expect(h.servicesInspect).toHaveBeenCalledWith(client, '8');
  });

  it('wires env, domains, volumes, backups, alerts, users, activity, and new system/deploys actions', async () => {
    const client = { fake: true };
    h.getClient.mockReturnValue(client);

    await loadIndex();

    const sub = (parentName: string, verb: string) =>
      findCommand(parentName).children.find((c) => c.cmdName.split(' ')[0] === verb)!;

    await sub('env', 'list').actionFn!('1');
    await sub('env', 'set').actionFn!('1', 'K', 'V', {});
    await sub('env', 'rm').actionFn!('1', 'K');
    // 0.12: `--preview` reaches the handlers on all three env verbs.
    await sub('env', 'list').actionFn!('1', { preview: true });
    expect(h.envList).toHaveBeenLastCalledWith(client, '1', { preview: true });
    await sub('env', 'set').actionFn!('1', 'K', 'V', { preview: true });
    expect(h.envSet).toHaveBeenLastCalledWith(client, '1', 'K', 'V', { preview: true });
    await sub('env', 'rm').actionFn!('1', 'K', { preview: true });
    expect(h.envRemove).toHaveBeenLastCalledWith(client, '1', 'K', { preview: true });
    await sub('domains', 'list').actionFn!();
    await sub('domains', 'add').actionFn!('1', 'h.test', {});
    await sub('domains', 'rm').actionFn!('1', '2');
    await sub('domains', 'verify').actionFn!('1', '2');
    expect(h.domainsVerify).toHaveBeenCalledWith(client, '1', '2');
    await sub('volumes', 'list').actionFn!({});
    expect(h.volumesList).toHaveBeenLastCalledWith(client, {});
    await sub('volumes', 'list').actionFn!({ server: '2' });
    expect(h.volumesList).toHaveBeenLastCalledWith(client, { server: '2' });
    await sub('volumes', 'rm').actionFn!('v', {});
    expect(h.volumesRemove).toHaveBeenLastCalledWith(client, 'v', {});
    await sub('volumes', 'rm').actionFn!('v', { server: '2' });
    expect(h.volumesRemove).toHaveBeenLastCalledWith(client, 'v', { server: '2' });
    await sub('volumes', 'files').actionFn!('nd-svc-data', undefined, {server:'2',json:true});
    expect(h.volumeFilesList).toHaveBeenCalledWith(client,'nd-svc-data','',{server:'2',json:true});
    await sub('volumes', 'files').actionFn!('nd-svc-data', 'dir', {});
    expect(h.volumeFilesList).toHaveBeenLastCalledWith(client,'nd-svc-data','dir',{});
    await sub('volumes', 'read').actionFn!('nd-svc-data','file',{server:'2',output:'out.bin'});
    expect(h.volumeFileRead).toHaveBeenCalledWith(client,'nd-svc-data','file',{server:'2',output:'out.bin'});
    await sub('volumes', 'write').actionFn!('nd-svc-data','file',{server:'2',file:'in.bin'});
    expect(h.volumeFileWrite).toHaveBeenCalledWith(client,'nd-svc-data','file',{server:'2',file:'in.bin'});
    await sub('volumes', 'mkdir').actionFn!('nd-svc-data','dir',{server:'2'});
    expect(h.volumeFileMkdir).toHaveBeenCalledWith(client,'nd-svc-data','dir',{server:'2'});
    await sub('volumes', 'delete-file').actionFn!('nd-svc-data','dir',{server:'2',yes:true});
    expect(h.volumeFileDelete).toHaveBeenCalledWith(client,'nd-svc-data','dir',{server:'2',yes:true});
    await sub('backups', 'list').actionFn!('1');
    await sub('backups', 'create').actionFn!('1');
    await sub('backups', 'restore').actionFn!('1', '2');
    await sub('alerts', 'list').actionFn!();
    await sub('alerts', 'create').actionFn!('n', 'cpu', '>', '5', {});
    await sub('alerts', 'rm').actionFn!('1');
    await findCommand('users').actionFn!();
    await findCommand('activity').actionFn!();
    await sub('system', 'export').actionFn!('out.json');
    await sub('system', 'import').actionFn!('bundle.json');
    await sub('system', 'update-check').actionFn!({ force: true });
    await sub('deploys', 'watch').actionFn!('1', '2');
    await findCommand('reset-link <idOrEmail>').actionFn!('admin@example.com');

    // Every action routed through the shared client.
    expect(h.getClient).toHaveBeenCalled();
  });

  it('wires the update-check force flag and the reset-link command', async () => {
    const client = { fake: true };
    h.getClient.mockReturnValue(client);

    await loadIndex();

    const update = findCommand('system').children.find((c) => c.cmdName === 'update-check')!;
    await update.actionFn!({ force: true });
    expect(h.systemUpdateCheck).toHaveBeenCalledWith(client, true);
    await update.actionFn!({});
    expect(h.systemUpdateCheck).toHaveBeenCalledWith(client, false);

    await findCommand('reset-link <idOrEmail>').actionFn!('2');
    expect(h.usersResetLink).toHaveBeenCalledWith(client, '2');
  });

  it('wires databases, templates, deploys, token, and system subcommands', async () => {
    const client = { fake: true };
    h.getClient.mockReturnValue(client);

    await loadIndex();

    const databases = findCommand('databases');
    await databases.children.find((c) => c.cmdName === 'list')!.actionFn!();
    expect(h.dbList).toHaveBeenCalledWith(client);
    await databases.children.find((c) => c.cmdName === 'create')!.actionFn!({});
    expect(h.dbCreate).toHaveBeenCalledWith(client, {});
    // 0.16 T8: `--server` reaches the command.
    await databases.children.find((c) => c.cmdName === 'create')!.actionFn!({ server: '2' });
    expect(h.dbCreate).toHaveBeenLastCalledWith(client, { server: '2' });
    // N17: `--cpu` arrives already in milli-CPU (its parser); `--memory` as megabytes.
    await databases.children.find((c) => c.cmdName === 'create')!.actionFn!({ cpu: 500, memory: 512 });
    expect(h.dbCreate).toHaveBeenLastCalledWith(client, { cpuMilli: 500, memoryMb: 512 });

    const templates = findCommand('templates');
    await templates.children.find((c) => c.cmdName === 'list')!.actionFn!();
    expect(h.tplList).toHaveBeenCalledWith(client);
    // N17: `--project <id>` reaches the command as `project`; without the flag the key is absent.
    const tplDeployCmd = templates.children.find((c) => c.cmdName === 'deploy <id>')!;
    await tplDeployCmd.actionFn!('nextjs', {});
    expect(h.tplDeploy).toHaveBeenCalledWith(client, 'nextjs', {});
    await tplDeployCmd.actionFn!('wordpress', { project: 7 });
    expect(h.tplDeploy).toHaveBeenCalledWith(client, 'wordpress', { project: 7 });

    const deploys = findCommand('deploys');
    await deploys.children.find((c) => c.cmdName === 'list <serviceId>')!.actionFn!('21');
    expect(h.deploysList).toHaveBeenCalledWith(client, '21');
    await deploys.children.find((c) => c.cmdName === 'rollback <serviceId> <deployId>')!.actionFn!('21', '99');
    expect(h.deploysRollback).toHaveBeenCalledWith(client, '21', '99');
    // The route, the SDK method and the panel button all had cancel; the CLI
    // was the one surface without it, so a deploy started from CI could only be
    // stopped from a browser.
    await deploys.children.find((c) => c.cmdName === 'cancel <serviceId> <deployId>')!.actionFn!('21', '99');
    expect(h.deploysCancel).toHaveBeenCalledWith(client, '21', '99');
    await deploys.children.find((c) => c.cmdName === 'rm <serviceId> <deployId>')!.actionFn!('21', '99', { yes: true });
    expect(h.deploysRemove).toHaveBeenCalledWith(client, '21', '99', true);
    await deploys.children.find((c) => c.cmdName === 'rm <serviceId> <deployId>')!.actionFn!('21', '99', {});
    expect(h.deploysRemove).toHaveBeenCalledWith(client, '21', '99', false);

    const token = findCommand('token');
    await token.children.find((c) => c.cmdName === 'create')!.actionFn!();
    expect(h.tokenCreate).toHaveBeenCalledWith(client);
    await token.children.find((c) => c.cmdName === 'list')!.actionFn!();
    expect(h.tokenList).toHaveBeenCalledWith(client);

    const system = findCommand('system');
    await system.children.find((c) => c.cmdName === 'info')!.actionFn!();
    expect(h.systemInfo).toHaveBeenCalledWith(client);
    await system.children.find((c) => c.cmdName === 'dashboard')!.actionFn!();
    expect(h.systemDashboard).toHaveBeenCalledWith(client);
    // `.env.example` has always pointed operators at `ninedeploy rotate-keys`;
    // until now no such command existed and `rotateSecrets` had no caller.
    await system.children.find((c) => c.cmdName === 'rotate-keys')!.actionFn!();
    expect(h.systemRotateKeys).toHaveBeenCalledWith(client);

    const plugins = findCommand('plugins');
    await plugins.children.find((c) => c.cmdName === 'list')!.actionFn!();
    expect(h.pluginsList).toHaveBeenCalledWith(client);
    await plugins.children.find((c) => c.cmdName === 'marketplace')!.actionFn!();
    expect(h.pluginsMarketplace).toHaveBeenCalledWith(client);
    await plugins.children.find((c) => c.cmdName === 'inspect <id>')!.actionFn!('s3-backups');
    expect(h.pluginsInspect).toHaveBeenCalledWith(client, 's3-backups');
    await plugins.children.find((c) => c.cmdName === 'install <target>')!.actionFn!('s3-backups', { source: 'marketplace' });
    expect(h.pluginsInstall).toHaveBeenCalledWith(client, 's3-backups', { source: 'marketplace' });
    await plugins.children.find((c) => c.cmdName === 'enable <id>')!.actionFn!('s3-backups');
    expect(h.pluginsEnable).toHaveBeenCalledWith(client, 's3-backups');
    await plugins.children.find((c) => c.cmdName === 'disable <id>')!.actionFn!('s3-backups');
    expect(h.pluginsDisable).toHaveBeenCalledWith(client, 's3-backups');
    await plugins.children.find((c) => c.cmdName === 'reload <id>')!.actionFn!('s3-backups');
    expect(h.pluginsReload).toHaveBeenCalledWith(client, 's3-backups');
    await plugins.children.find((c) => c.cmdName === 'uninstall <id>')!.actionFn!('s3-backups');
    expect(h.pluginsUninstall).toHaveBeenCalledWith(client, 's3-backups');

    const configCenter = findCommand('config-center');
    await configCenter.children.find((c) => c.cmdName === 'list')!.actionFn!({ category: 'general' });
    expect(h.configCenterList).toHaveBeenCalledWith(client, { category: 'general' });
    await configCenter.children.find((c) => c.cmdName === 'get <key>')!.actionFn!('site_name');
    expect(h.configCenterGet).toHaveBeenCalledWith(client, 'site_name');
    await configCenter.children.find((c) => c.cmdName === 'set <key> <value>')!.actionFn!('site_name', 'NineDeploy', { secret: false });
    expect(h.configCenterSet).toHaveBeenCalledWith(client, 'site_name', 'NineDeploy', { secret: false });
    await configCenter.children.find((c) => c.cmdName === 'delete <key>')!.actionFn!('site_name');
    expect(h.configCenterDelete).toHaveBeenCalledWith(client, 'site_name');

    const demo = findCommand('demo');
    await demo.children.find((c) => c.cmdName === 'seed')!.actionFn!();
    expect(h.demoSeed).toHaveBeenCalledWith(client);

    const workspaces = findCommand('workspaces');
    await workspaces.children.find((c) => c.cmdName === 'list')!.actionFn!();
    expect(h.workspacesList).toHaveBeenCalledWith(client);
    await workspaces.children.find((c) => c.cmdName === 'get <id>')!.actionFn!('1');
    expect(h.workspacesGet).toHaveBeenCalledWith(client, '1');
    await workspaces.children.find((c) => c.cmdName === 'create <name>')!.actionFn!('Team Beta', { desc: 'Desc' });
    expect(h.workspacesCreate).toHaveBeenCalledWith(client, 'Team Beta', { description: 'Desc' });
    await workspaces.children.find((c) => c.cmdName === 'delete <id>')!.actionFn!('1');
    expect(h.workspacesDelete).toHaveBeenCalledWith(client, '1');
    // N17: the flags are optional and each sets one limit; --cpu reaches the action already in milli-CPU (its parser) and the command as cpuMilli.
    await workspaces.children.find((c) => c.cmdName === 'limits <id>')!.actionFn!('7', { services: 10, concurrentDeploys: 0, cpu: 500, memory: 2048, backupStorage: 512 });
    expect(h.workspacesLimits).toHaveBeenCalledWith(client, '7', { services: 10, concurrentDeploys: 0, cpuMilli: 500, memoryMb: 2048, backupStorageMb: 512 });
    await workspaces.children.find((c) => c.cmdName === 'usage <id>')!.actionFn!('7', { days: 7, csv: true });
    expect(h.workspacesUsage).toHaveBeenCalledWith(client, '7', { days: 7, csv: true });
    await workspaces.children.find((c) => c.cmdName === 'default-limits')!.actionFn!({ services: 10 });
    expect(h.workspacesDefaultLimits).toHaveBeenCalledWith(client, { services: 10 });
    // N17: either switch flag sets the requirement; with neither the command only reads (no key goes to the command).
    const defaultLimits = workspaces.children.find((c) => c.cmdName === 'default-limits')!;
    await defaultLimits.actionFn!({ requireWorkspace: true });
    expect(h.workspacesDefaultLimits).toHaveBeenCalledWith(client, { requireWorkspace: true });
    await defaultLimits.actionFn!({ allowNoWorkspace: true, services: 2 });
    expect(h.workspacesDefaultLimits).toHaveBeenCalledWith(client, { services: 2, requireWorkspace: false });

    await findCommand('system').children.find((c) => c.cmdName === 'prune')!.actionFn!();
    expect(h.housekeepingPrune).toHaveBeenCalledWith(client);

    const server = findCommand('server');
    await server.children.find((c) => c.cmdName === 'start')!.actionFn!({ port: '3000' });
    expect(h.serverStartAction).toHaveBeenCalledWith({ port: '3000' });
    await server.children.find((c) => c.cmdName === 'stop')!.actionFn!({ name: 'ninedeploy' });
    expect(h.serverStopAction).toHaveBeenCalledWith({ name: 'ninedeploy' });
    await server.children.find((c) => c.cmdName === 'status')!.actionFn!({ port: '3000' });
    expect(h.serverStatusAction).toHaveBeenCalledWith({ port: '3000' });
    await server.children.find((c) => c.cmdName === 'logs')!.actionFn!({ lines: '50' });
    expect(h.serverLogsAction).toHaveBeenCalledWith({ lines: '50' });

    await findCommand('init').actionFn!();
    expect(h.setupAction).toHaveBeenCalled();

    await findCommand('doctor').actionFn!();
    expect(h.doctorAction).toHaveBeenCalledWith(client, undefined);

    const firewall = findCommand('firewall');
    await firewall.children.find((c) => c.cmdName === 'status')!.actionFn!();
    expect(h.firewallStatus).toHaveBeenCalledWith(client);
    await firewall.children.find((c) => c.cmdName === 'enable')!.actionFn!();
    expect(h.firewallToggle).toHaveBeenCalledWith(client, true);
    await firewall.children.find((c) => c.cmdName === 'disable')!.actionFn!();
    expect(h.firewallToggle).toHaveBeenCalledWith(client, false);
    await firewall.children.find((c) => c.cmdName === 'recommended')!.actionFn!();
    expect(h.firewallApplyRecommended).toHaveBeenCalledWith(client);
    await firewall.children.find((c) => c.cmdName === 'allow <port>')!.actionFn!('5432', { proto: 'tcp' });
    expect(h.firewallAddRule).toHaveBeenCalledWith(client, '5432', { proto: 'tcp', action: 'allow' });
    await firewall.children.find((c) => c.cmdName === 'deny <port>')!.actionFn!('8080', { proto: 'tcp' });
    expect(h.firewallAddRule).toHaveBeenCalledWith(client, '8080', { proto: 'tcp', action: 'deny' });
    await firewall.children.find((c) => c.cmdName === 'rm <id>')!.actionFn!('3');
    expect(h.firewallDeleteRule).toHaveBeenCalledWith(client, '3');
  });
});
