import { expect, it, vi } from 'vitest';
import type { NineDeployClient } from '../src/client.js';
import { servicesGet, servicesDeploy, servicesLogs, servicesLifecycle, servicesLifecycleStatus, servicesDelete, servicesSticky, servicesPorts, servicesDeployHook, servicesExport, servicesCompose, servicesInspect, servicesSourceMaps } from '../src/commands/services.js';
import { deploysList, deploysRollback, deploysCancel, deploysRemove } from '../src/commands/misc.js';
import { webhooksList, webhooksAdd, webhooksRemove, webhooksShow } from '../src/commands/webhooks.js';
import { egressSetAction, egressClearAction } from '../src/commands/egress.js';
import { ipsSetAction } from '../src/commands/hostIps.js';
import { panelBackupListAction, panelBackupSetAction } from '../src/commands/panelBackup.js';
import { backupsList } from '../src/commands/manage.js';
import { deploysDiagnose } from '../src/commands/aiDiagnose.js';
import { canaryPromote } from '../src/commands/canary.js';
import { approvalsDecide } from '../src/commands/approvals.js';
import { ciDecide } from '../src/commands/ci.js';
import { standbyStatusCmd } from '../src/commands/databaseStandby.js';
import { upgradeStatus } from '../src/commands/databaseUpgrade.js';
import { versionShow } from '../src/commands/databaseVersion.js';
import { pitrStatus } from '../src/commands/pitr.js';
import { databasePgbouncer } from '../src/commands/pgbouncer.js';
import { emailTemplatesList } from '../src/commands/emailTemplates.js';
import { notificationsTest } from '../src/commands/notifications.js';
import { logsSearch } from '../src/commands/logs.js';
import { monitorsShow } from '../src/commands/uptime.js';
import { terminalsShow } from '../src/commands/operations.js';

vi.mock('../src/prompts.js', () => ({
  promptHidden: async () => '',
  prompt: async (message: string) => message.includes('confirm removal') ? 'delete' : message.includes('confirm deletion') ? '16' : '',
}));

type Run = (client: NineDeployClient, raw: string) => Promise<unknown>;

async function observe(run: Run, raw: string) {
  const calls: string[] = [];
  const stop = new Error('SDK boundary');
  function stub(path: string): unknown {
    return new Proxy(() => undefined, {
      get: (_, key) => stub(path ? `${path}.${String(key)}` : String(key)),
      apply: (_, __, args) => {
        calls.push(path + JSON.stringify(args));
        throw stop;
      },
    });
  }
  const exit = process.exitCode;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    try {
      await run(stub('') as NineDeployClient, raw);
    } catch (e) {
      if (e !== stop && !(e instanceof Error && e.message.startsWith('Usage:'))) throw e;
      if (e !== stop) return calls;
    }
    if (!calls.length) expect(process.exitCode).toBe(1);
    return calls;
  } finally {
    process.exitCode = exit;
    log.mockRestore();
    error.mockRestore();
  }
}

// Each action must reject ambiguous IDs before the SDK can target another resource.
const cases: [string, string, Run][] = [
  ['servicesGet', 'services.get', (c, x) => servicesGet(c, x)],
  ['servicesDeploy', 'deploys.trigger', (c, x) => servicesDeploy(c, x)],
  ['servicesLogs', 'services.logs', (c, x) => servicesLogs(c, x)],
  ['servicesLifecycle', 'services.stop', (c, x) => servicesLifecycle(c, 'stop', x)],
  ['servicesLifecycleStatus', 'services.lifecycle', (c, x) => servicesLifecycleStatus(c, x)],
  ['servicesDelete', 'services.remove', (c, x) => servicesDelete(c, x)],
  ['servicesSticky', 'domains.setStickySession', (c, x) => servicesSticky(c, x, { enable: true })],
  ['servicesPorts', 'services.update', (c, x) => servicesPorts(c, x, [], { clear: true })],
  ['servicesDeployHook', 'services.deployHook.get', (c, x) => servicesDeployHook(c, x)],
  ['servicesExport', 'services.get', (c, x) => servicesExport(c, x)],
  ['servicesCompose', 'services.get', (c, x) => servicesCompose(c, x)],
  ['servicesInspect', 'services.get', (c, x) => servicesInspect(c, x)],
  ['servicesSourceMaps', 'services.errors.sourceMaps.list', (c, x) => servicesSourceMaps(c, x, [], {  })],
  ['deploysList', 'deploys.list', (c, x) => deploysList(c, x)],
  ['deploysRollback', 'deploys.rollback', (c, x) => deploysRollback(c, '5', x)],
  ['deploysCancel', 'deploys.cancel', (c, x) => deploysCancel(c, '5', x)],
  ['deploysRemove', 'deploys.remove', (c, x) => deploysRemove(c, '5', x, true)],
  ['webhooksList', 'webhooks.list', (c, x) => webhooksList(c, x)],
  ['webhooksAdd', 'webhooks.create', (c, x) => webhooksAdd(c, x, 'main')],
  ['webhooksRemove', 'webhooks.remove', (c, x) => webhooksRemove(c, '5', x)],
  ['webhooksShow', 'webhooks.list', (c, x) => webhooksShow(c, x, '5')],
  ['egressSetAction', 'egress.set', (c, x) => egressSetAction(c, x, '192.0.2.1')],
  ['egressClearAction', 'egress.clear', (c, x) => egressClearAction(c, x)],
  ['ipsSetAction', 'hostIps.set', (c, x) => ipsSetAction(c, '192.0.2.1', { service: x })],
  ['panelBackupListAction', 'system.panelBackup.list', (c, x) => panelBackupListAction(c, { destination: x })],
  ['panelBackupSetAction', 'system.panelBackup.update', (c, x) => panelBackupSetAction(c, { destination: x })],
  ['backupsList', 'backups.listForDb', (c, x) => backupsList(c, x)],
  ['deploysDiagnose', 'ai.diagnose', (c, x) => deploysDiagnose(c, '5', x)],
  ['canaryPromote', 'deploys.promoteCanary', (c, x) => canaryPromote(c, '5', { deployment: x })],
  ['approvalsDecide', 'deploys.approve', (c, x) => approvalsDecide(c, 'approve', '5', { deployment: x })],
  ['ciDecide', 'ci.jobs.cancel', (c, x) => ciDecide(c, 'cancel', '5', x)],
  ['standbyStatusCmd', 'databases.standby.status', (c, x) => standbyStatusCmd(c, x)],
  ['upgradeStatus', 'databases.upgrades.options', (c, x) => upgradeStatus(c, x)],
  ['versionShow', 'databases.version.get', (c, x) => versionShow(c, x)],
  ['pitrStatus', 'databases.pitr.get', (c, x) => pitrStatus(c, x)],
  ['databasePgbouncer', 'databases.pgbouncerStatus', (c, x) => databasePgbouncer(c, x, 'status')],
  ['emailTemplatesList', 'emailTemplates.list', (c, x) => emailTemplatesList(c, x)],
  ['notificationsTest', 'notifications.testChannel', (c, x) => notificationsTest(c, x)],
  ['logsSearch', 'logDrains.search', (c, x) => logsSearch(c, 'line', { service: x })],
  ['monitorsShow', 'monitors.get', (c, x) => monitorsShow(c, x)],
  ['terminalsShow', 'terminals.get', (c, x) => terminalsShow(c, x)],
];

it.each(cases)('%s only accepts canonical decimal IDs', async (_, method, run) => {
  const valid = await observe(run, '16');
  expect(valid).toHaveLength(1);
  expect(valid[0]?.startsWith(`${method}[`)).toBe(true);
  expect(valid[0]).toContain('16');
  for (const raw of ['0x10', '1e1', '016', '1.5', '9007199254740993', '-1', '0']) {
    expect(await observe(run, raw), raw).toEqual([]);
  }
});
