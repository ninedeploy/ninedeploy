/**
 * A quoted .env value may run over several lines (a PEM key), as dotenv reads
 * it. `rest` is what follows the `=` on line `start`; the answer is the line
 * its quote closes on and the value between the quotes, or null when it opens
 * no quote, closes it on the same line, or never closes it — a quote that is
 * followed by anything but a comment closes nothing, so an unbalanced line
 * swallows no variable after it.
 */
function findUnescapedQuote(s: string, quote: string, from = 0): number {
  for (let i = from; i < s.length; i++) {
    if (quote === '"' && s[i] === '\\') { i++; continue; }
    if (s[i] === quote) return i;
  }
  return -1;
}

export function multilineDotenvValue(lines: readonly string[], start: number, rest: string): { end: number; value: string } | null {
  const text = rest.trimStart().replace(/\r$/, '');
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || findUnescapedQuote(text, quote, 1) !== -1) return null;
  const value = [text.slice(1)];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '');
    const at = findUnescapedQuote(line, quote, 0);
    if (at === -1) {
      value.push(line);
      continue;
    }
    return /^\s*(#.*)?$/.test(line.slice(at + 1)) ? { end: i, value: [...value, line.slice(0, at)].join('\n') } : null;
  }
  return null;
}
