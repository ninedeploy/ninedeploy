import type { NineDeployClient } from '@ninedeploy/sdk';
import { c } from '../lib/format.js';
import { plain } from '../lib/terminalText.js';

export async function firewallStatus(client: NineDeployClient): Promise<void> {
  try {
    const status = await client.firewall.status();
    console.log();
    console.log(`  ${c.bold('Host Firewall (UFW) Status:')} ${status.active ? c.green('Active (Protecting)') : c.yellow('Inactive')}`);
    console.log(`  ${c.gray('Installed:')}         ${status.installed ? 'yes' : 'no'}`);
    console.log(`  ${c.gray('Default Policies:')}  Incoming: ${status.defaultIncoming} | Outgoing: ${status.defaultOutgoing}`);
    console.log();

    if (status.rules && status.rules.length > 0) {
      console.log(`  ${c.bold('Active Ingress & Port Rules:')}`);
      console.log(`  ${'-'.repeat(70)}`);
      console.log(`  ${'ID'.padEnd(5)} ${'To (Port)'.padEnd(20)} ${'Action'.padEnd(12)} ${'From'.padEnd(20)} Comment`);
      console.log(`  ${'-'.repeat(70)}`);
      for (const r of status.rules) {
        const paint = r.action.includes('ALLOW') ? c.green : c.red;
        console.log(
          `  ${String(r.id).padEnd(5)} ${r.to.padEnd(20)} ${paint(r.action.padEnd(12))} ${r.from.padEnd(20)} ${r.comment || ''}`
        );
      }
      console.log(`  ${'-'.repeat(70)}`);
    } else {
      console.log(`  ${c.gray('No active port rules configured.')}`);
    }
    console.log();
  } catch (err) {
    console.error(`  ${c.red('✗ Could not fetch firewall status:')} ${plain(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  }
}

export async function firewallToggle(client: NineDeployClient, enable: boolean): Promise<void> {
  try {
    await client.firewall.toggle(enable);
    console.log(`  ${c.green(`✓ Host firewall ${enable ? 'enabled' : 'disabled'}.`)}`);
  } catch (err) {
    console.error(`  ${c.red('✗ Failed to toggle firewall:')} ${plain(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  }
}

export async function firewallAddRule(
  client: NineDeployClient,
  port: string,
  opts: { proto?: 'tcp' | 'udp' | 'any'; action?: 'allow' | 'deny' | 'limit'; from?: string; comment?: string }
): Promise<void> {
  try {
    await client.firewall.addRule({
      port,
      proto: opts.proto ?? 'tcp',
      action: opts.action ?? 'allow',
      from: opts.from,
      comment: opts.comment,
    });
    console.log(`  ${c.green(`✓ Rule added: ${opts.action ?? 'allow'} port ${port}/${opts.proto ?? 'tcp'}`)}`);
  } catch (err) {
    console.error(`  ${c.red('✗ Failed to add firewall rule:')} ${plain(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  }
}

export async function firewallDeleteRule(client: NineDeployClient, id: string): Promise<void> {
  try {
    await client.firewall.deleteRule(id);
    console.log(`  ${c.green(`✓ Rule ${id} deleted.`)}`);
  } catch (err) {
    console.error(`  ${c.red('✗ Failed to delete firewall rule:')} ${plain(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  }
}

export async function firewallApplyRecommended(client: NineDeployClient): Promise<void> {
  try {
    await client.firewall.applyRecommended();
    console.log(`  ${c.green('✓ Recommended VPS firewall profile applied (22 SSH, 80 HTTP, 443 HTTPS allowed; UFW enabled).')}`);
  } catch (err) {
    console.error(`  ${c.red('✗ Failed to apply recommended firewall profile:')} ${plain(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  }
}
