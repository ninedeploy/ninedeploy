import { spawnValidated } from '../lib/spawnValidated.js';
import type { AgentOpModule } from './index.js';

/**
 * X4: the node's Docker networks, for the panel's Doctor.
 *
 * `docker.networkList` answers facts and decides nothing — the panel counts
 * what is left of the address space and says whose network it is, so a rule
 * can change without an agent update:
 *
 *   ND-NETPOOLS <json>   the daemon's `default-address-pools`, null when it runs on Docker's own;
 *                        no such line when Docker did not say
 *   ND-NETWORK <json>    one per network: name, driver, scope, IPv4 subnets, containers
 *   ND-NETWORKS <n>      how many there were; an answer without it was cut short
 *
 * The containers come from `docker ps -a`, not from the network: `network
 * inspect` names running endpoints alone, and a network only stopped
 * containers need would read as empty.
 */

const TIMEOUT_MS = 10_000;
/** `network inspect` fails when a network goes between the two calls; the list is read again. */
const ATTEMPTS = 3;
const MAX_BYTES = 4 * 1024 * 1024;

const NETWORK_FORMAT = '{"id":{{json .Id}},"name":{{json .Name}},"driver":{{json .Driver}},"scope":{{json .Scope}},"ipam":{{json .IPAM.Config}}}';
const CONTAINER_FORMAT = '{"names":{{json .Names}},"networks":{{json .Networks}}}';

async function docker(args: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  let bytes = 0;
  const code = await spawnValidated('docker', args, (line) => {
    bytes += Buffer.byteLength(line);
    if (bytes <= MAX_BYTES) lines.push(line);
  }, { timeoutMs: TIMEOUT_MS });
  if (bytes > MAX_BYTES) throw new Error('Docker network list too large');
  return { code, lines };
}

const failed = (what: string, lines: readonly string[]): Error =>
  new Error(`${what} failed: ${lines.join(' ').replace(/\s+/g, ' ').trim().slice(-300)}`);

interface RawNetwork { id: string; name: string; driver: string; scope: string; ipam: Array<{ Subnet?: string }> | null }

async function readNetworks(): Promise<RawNetwork[]> {
  let last: string[] = [];
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const ids = await docker(['network', 'ls', '-q', '--no-trunc']);
    if (ids.code !== 0) throw failed('docker network ls', ids.lines);
    const wanted = ids.lines.map((line) => line.trim()).filter((line) => /^[a-z0-9]{12,64}$/.test(line));
    if (wanted.length === 0) return [];
    const res = await docker(['network', 'inspect', '--format', NETWORK_FORMAT, ...wanted]);
    if (res.code === 0) return res.lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as RawNetwork);
    last = res.lines;
  }
  throw failed('docker network inspect', last);
}

/** Which containers name each network, stopped ones included. */
async function readMembers(): Promise<Map<string, string[]>> {
  const res = await docker(['ps', '-a', '--no-trunc', '--format', CONTAINER_FORMAT]);
  if (res.code !== 0) throw failed('docker ps', res.lines);
  const members = new Map<string, string[]>();
  for (const line of res.lines) {
    if (!line.startsWith('{')) continue;
    const row = JSON.parse(line) as { names: string; networks: string };
    const name = row.names.split(',')[0]!;
    for (const network of row.networks.split(',').filter(Boolean)) members.set(network, [...(members.get(network) ?? []), name]);
  }
  return members;
}

/** `default-address-pools` as the daemon has it, as JSON; `null` for Docker's own. Undefined when it did not say (too old, or `docker info` ran out of time): not a reason to count with pools it may not have. */
async function readPools(): Promise<string | undefined> {
  const res = await docker(['info', '--format', '{{json .DefaultAddressPools}}']);
  return res.code === 0 ? res.lines.find((l) => l.startsWith('[') || l === 'null') : undefined;
}

export const networkOps: AgentOpModule = {
  name: 'agentOps/networks.ts',
  caps: ['docker.networkList'],
  ops: {
    'docker.networkList': {
      cap: 'docker.networkList',
      sealedOnly: true,
      async run(_params, onLine) {
        const [pools, networks, members] = await Promise.all([readPools(), readNetworks(), readMembers()]);
        if (pools !== undefined) onLine(`ND-NETPOOLS ${pools}`);
        for (const net of networks) {
          const subnets = (net.ipam ?? []).map((c) => c.Subnet).filter((s): s is string => typeof s === 'string' && !s.includes(':'));
          // A Swarm task's network shows in `ps` under its name too; one that shows its id is matched by it.
          const containers = members.get(net.name) ?? members.get(net.id) ?? [];
          onLine(`ND-NETWORK ${JSON.stringify({ name: net.name, driver: net.driver, scope: net.scope, subnets, containers })}`);
        }
        onLine(`ND-NETWORKS ${networks.length}`);
        return 0;
      },
    },
  },
};
