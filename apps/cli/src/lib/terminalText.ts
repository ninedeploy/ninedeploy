/**
 * Text from a provider (the panel, GitHub, a registry) made safe for a terminal. Such text
 * is attacker-influenced (a login, a repository name, a hostname), and a terminal acts on
 * control sequences: OSC/DCS/APC/PM/SOS strings (a window title, a hyperlink, even a
 * clipboard write), CSI (SGR included), stray escapes, and C0/DEL/C1 controls. Those are
 * one-line metadata fields, so nothing is kept: tab/LF/CR too — a newline in a login could
 * forge a second status line.
 *
 * A leaf module: `lib/format.ts` cleans every `error()` line with it, and
 * `commands/sources.ts` re-exports it for the commands that clean other output.
 */
const ESC = String.fromCharCode(27);
const PROVIDER_TEXT_CONTROL = new RegExp(
  `${ESC}[\\]PX^_][\\s\\S]*?(?:${String.fromCharCode(7)}|${ESC}\\\\|$)` +
    `|${ESC}\\[[0-?]*[ -/]*[@-~]` +
    `|${ESC}[\\s\\S]?` +
    '|[\\u0000-\\u001f\\u007f-\\u009f]',
  'g',
);
export const plain = (value: unknown): string => String(value).replace(PROVIDER_TEXT_CONTROL, '');

/**
 * The same, keeping SGR colour codes — the CLI's own (`c.*`, `statusColor`) and the ones
 * callers pass into tables. Any other match — an OSC/DCS string, a non-SGR CSI such as
 * `ESC[2K`, a stray escape, a control character — is removed. For the cells `table()`
 * and the values `kv()` print: a service or database name is provider-controlled text.
 */
const SGR_ONLY = new RegExp(`^${ESC}\\[[0-9;]*m$`);
export const keepColors = (value: unknown): string => String(value).replace(PROVIDER_TEXT_CONTROL, (m) => (SGR_ONLY.test(m) ? m : ''));
