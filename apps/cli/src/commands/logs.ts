/**
 * `ninedeploy logs search` — G-16 cluster log search via
 * the configured Loki drain. The CLI is a thin renderer
 * around `client.logDrains.search(...)`: the heavy
 * lifting is the upstream Loki query.
 */
import { resourceId } from '../lib/resourceId.js';
import type { NineDeployClient } from '../client.js';
import { c, error, header, info, spinner } from '../lib/format.js';

const num = (v: string, usage: string, parse: (value: string) => number = Number): number => {
  const n = parse(v);
  if (v.trim() === '' || !Number.isInteger(n) || n < 1) {
    error(usage);
    throw new Error(usage);
  }
  return n;
};

/**
 * F880: a searched line is container stdout of any tenant's service (and its
 * `service` label comes from the shipping pipeline), so it must not drive the
 * operator's terminal. Same filter as F538 (`deploys watch`, manage.ts): SGR
 * colours are kept; OSC/DCS strings (OSC 52 clipboard write, window title),
 * non-SGR CSI (cursor moves, erase, clear screen), stray escapes and C0/DEL/C1
 * controls other than tab, LF and CR are dropped.
 */
const ESC = String.fromCharCode(27);
const TERMINAL_CONTROL = new RegExp(
  `${ESC}[\\]PX^_][\\s\\S]*?(?:${String.fromCharCode(7)}|${ESC}\\\\|$)` +
    `|${ESC}\\[[0-?]*[ -/]*[@-~]` +
    `|${ESC}[\\s\\S]?` +
    '|[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f]',
  'g',
);
const SGR_ONLY = new RegExp(`^${ESC}\\[[0-9;]*m$`);
export const terminalSafe = (s: string): string => s.replace(TERMINAL_CONTROL, (m) => (SGR_ONLY.test(m) ? m : ''));

export async function logsSearch(
  client: NineDeployClient,
  query: string,
  opts: { service?: string; since?: string; limit?: string; drain?: string; json?: boolean } = {},
): Promise<void> {
  if (!query) {
    error('Usage: ninedeploy logs search <query> [--service <id>] [--since 15m] [--drain <id>]');
    return;
  }
  const sinceMinutes = parseSinceMinutes(opts.since ?? '15m');
  const limit = opts.limit ? num(opts.limit, 'Usage: --limit <N>') : undefined;
  const drainId = opts.drain !== undefined ? num(opts.drain, 'Usage: --drain <id>', resourceId) : undefined;
  const serviceId = opts.service !== undefined ? num(opts.service, 'Usage: --service <id>', resourceId) : undefined;
  const search = () => client.logDrains.search({ query, serviceId, sinceMinutes, limit, drainId });
  // No progress line with `--json`: stdout stays parseable.
  const result = await (opts.json ? search() : spinner('Searching logs', search));
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  header('Log search');
  info(`Drain:      ${result.drain.name} (${result.drain.type})`);
  info(`Window:     ${result.window.since} → ${result.window.until}`);
  if (result.serviceId != null) info(`Service ID: ${result.serviceId}`);
  info(`Matches:    ${result.lines.length}`);
  if (result.lines.length === 0) {
    info('(no matches in the window)');
    return;
  }
  console.log();
  for (const line of result.lines) {
    const ts = new Date(line.ts).toISOString();
    const svc = line.service ? c.dim(`[${terminalSafe(line.service)}]`) : '';
    console.log(`${c.dim(ts)} ${svc} ${terminalSafe(line.line)}`);
  }
}

/** Parse `15m` / `2h` / `30s` / `1d` into minutes. The
 *  search route caps at 7d, so anything larger is clamped. */
function parseSinceMinutes(input: string): number {
  const m = /^(\d+)([smhd])$/.exec(input.trim());
  if (!m) {
    error(`Invalid --since value "${input}" (expected e.g. 15m, 2h, 1d)`);
    throw new Error(`Invalid --since value: ${input}`);
  }
  const n = Number(m[1]);
  switch (m[2]) {
    case 's': return Math.min(7 * 24 * 60, Math.max(1, Math.ceil(n / 60)));
    case 'm': return Math.min(7 * 24 * 60, Math.max(1, n));
    case 'h': return Math.min(7 * 24 * 60, Math.max(1, n * 60));
    case 'd': return Math.min(7 * 24 * 60, Math.max(1, n * 24 * 60));
    default: return 15;
  }
}
