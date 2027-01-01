/** Colors, spinners, tables, banners. */
import { keepColors, plain } from './terminalText.js';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const BLUE = '\x1b[34m';
const MAGENTA = '\x1b[35m';
const CYAN = '\x1b[36m';
const GRAY = '\x1b[90m';

/** Colours are for a terminal: in a file or a pipe the codes are noise. NO_COLOR and FORCE_COLOR decide first. */
const colours = (): boolean => (process.env['NO_COLOR'] ? false : process.env['FORCE_COLOR'] ? process.env['FORCE_COLOR'] !== '0' : process.stdout.isTTY === true);
const paint = (code: string, s: string): string => (colours() ? `${code}${s}${RESET}` : s);

export const c = {
  reset: (s: string) => paint(RESET, s),
  bold: (s: string) => paint(BOLD, s),
  dim: (s: string) => paint(DIM, s),
  red: (s: string) => paint(RED, s),
  green: (s: string) => paint(GREEN, s),
  yellow: (s: string) => paint(YELLOW, s),
  blue: (s: string) => paint(BLUE, s),
  magenta: (s: string) => paint(MAGENTA, s),
  cyan: (s: string) => paint(CYAN, s),
  gray: (s: string) => paint(GRAY, s),
};

const STATUS_COLORS: Record<string, (s: string) => string> = {
  running: c.green,
  healthy: c.green,
  active: c.green,
  sent: c.green,
  ok: c.green,
  stopped: c.gray,
  idle: c.gray,
  deploying: c.yellow,
  building: c.yellow,
  queued: c.yellow,
  awaiting_approval: c.magenta,
  awaiting_ci: c.yellow,
  pending: c.yellow,
  creating: c.yellow,
  error: c.red,
  failed: c.red,
  unhealthy: c.red,
};

export function statusColor(status: string): string {
  const color = Object.hasOwn(STATUS_COLORS, status) ? STATUS_COLORS[status] : undefined;
  return color ? color(status) : status;
}

export function banner(): void {
  console.log([
    c.magenta(`╔${'═'.repeat(44)}╗`),
    `${c.magenta('║')}  ${c.bold('   9 NineDeploy')}  ${c.dim('Self-hosted PaaS')}        ${c.magenta('║')}`,
    `${c.magenta('║')}  ${c.gray('Deploy from Git or Docker in one click')}   ${c.magenta('║')}`,
    c.magenta(`╚${'═'.repeat(44)}╝`),
  ].join('\n'));
  console.log();
}

/** Simple spinner that shows a message while a promise resolves. */
export async function spinner<T>(msg: string, fn: () => Promise<T>): Promise<T> {
  // Piped/CI stdout is not a TTY: `\r`-frames would smear braille garbage
  // through captured logs. Non-TTY output stays to a single plain line.
  const isTTY = process.stdout.isTTY === true;
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;
  const interval = isTTY
    ? setInterval(() => {
        process.stdout.write(`\r${CYAN}${frames[i % frames.length]}${RESET} ${msg}...`);
        i++;
      }, 80)
    : null;
  if (!isTTY) process.stdout.write(`${msg}... `);
  try {
    const result = await fn();
    clearInterval(interval ?? undefined);
    if (isTTY) {
      process.stdout.write(`\r${GREEN}✓${RESET} ${msg}\n`);
    } else {
      process.stdout.write(`✓\n`);
    }
    return result;
  } catch (err) {
    clearInterval(interval ?? undefined);
    if (isTTY) {
      process.stdout.write(`\r${RED}✗${RESET} ${msg}\n`);
    } else {
      process.stdout.write(`✗\n`);
    }
    throw err;
  }
}

/** ANSI SGR escape sequence — built from a fragment so the source carries no
 *  literal control character and the regex stays a literal (biome-friendly). */
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** Visible length: ANSI SGR escapes render as zero width, so they must not
 *  count toward column widths or padding budgets. */
function visibleLength(s: string): number {
  return s.replace(ANSI_SGR, '').length;
}

/** Pad a (possibly colored) cell to `width` VISIBLE characters — padding is
 *  appended after any reset escape, so escape bytes never consume the budget. */
function padVisible(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - visibleLength(s)));
}

/** Print a formatted table from an array of objects. */
export function table(rows: Record<string, unknown>[], columns?: string[]): void {
  if (rows.length === 0) { console.log(c.gray('  (empty)')); return; }
  const cols = columns ?? Object.keys(rows[0] ?? {});
  const widths = cols.map((col) =>
    rows.reduce((width, row) => Math.max(width, visibleLength(String(row[col] ?? ''))), col.length),
  );

  // Header
  const header = cols.map((col, i) => col.padEnd(widths[i]!)).join('  ');
  console.log(`  ${c.bold(c.cyan(header))}`);
  console.log(`  ${'─'.repeat(widths.reduce((a, b) => a + b + 2, -2))}`);

  // Rows
  for (const row of rows) {
    const cells = cols.map((col, i) => {
      // A name or other field is provider-controlled text: no escapes but the CLI's own
      // colours, no control characters (a newline here would forge a table row).
      const val = keepColors(String(row[col] ?? ''));
      // statusColor AFTER padding would shift shorter cells; padVisible works
      // for BOTH colored and pre-colored-by-the-caller values (call sites
      // pass c.dim('—') / c.gray('never') straight into table()).
      if (col === 'status' || col === 'health') return padVisible(statusColor(val), widths[i]!);
      return padVisible(val, widths[i]!);
    });
    console.log(`  ${cells.join('  ')}`);
  }
  console.log();
}

/** Print a key-value pair with alignment. */
export function kv(key: string, value: unknown, indent = 2): void {
  const padded = ' '.repeat(indent);
  const val = value === null || value === undefined ? c.gray('—') : keepColors(String(value));
  console.log(`${padded}${c.gray(key.padEnd(16))} ${val}`);
}

/** Print a section header. */
export function header(title: string): void {
  console.log();
  console.log(`  ${c.bold(c.cyan(title))}`);
  console.log(`  ${c.gray('─'.repeat(Math.max(title.length + 2, 30)))}`);
}

/** Print an error and mark the process as failed (exit code 1, no hard exit). */
export function error(msg: string, code = 1): void {
  // Every command's catch prints `err.message` here, and that text is the panel's or a
  // provider's — it echoes user-controlled strings. The convention (no escapes, no forged
  // lines) is kept once, at the one place every error leaves through.
  console.error(`\n  ${c.red('✗')} ${plain(msg)}\n`);
  process.exitCode = code;
}

/** Print a success message. */
export function success(msg: string): void {
  console.log(`  ${c.green('✓')} ${c.green(msg)}`);
}

/** Print an info message. */
export function info(msg: string): void {
  console.log(`  ${c.blue('ℹ')} ${c.dim(msg)}`);
}

/** Format bytes to human readable. */
export function fmtBytes(b: number): string {
  if (!b) return '0 B';
  const mb = b / 1048576;
  if (mb < 1) return `${(b / 1024).toFixed(0)} KB`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

/** Format relative time. */
export function fmtTime(ts: string | null | undefined): string {
  if (!ts) return c.gray('never');
  const diff = Date.now() - new Date(ts).getTime();
  if (diff <= -86400000) return new Date(ts).toLocaleDateString();
  if (diff <= -3600000) return `in ${Math.floor(-diff / 3600000)}h`;
  if (diff <= -60000) return `in ${Math.floor(-diff / 60000)}m`;
  // Up to a minute ahead is a server clock that runs a little fast: "just now", below.
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return new Date(ts).toLocaleDateString();
}
