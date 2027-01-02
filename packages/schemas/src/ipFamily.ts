/** 4 for an IPv4 address, 6 for an IPv6 one (shape only; browsers share this package), else 0. */
export function ipFamily(ip: string): 0 | 4 | 6 {
  const isV4 = (s: string) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    return m !== null && m.slice(1).every((o) => Number(o) <= 255);
  };
  if (isV4(ip)) return 4;
  if (ip.length > 45 || !ip.includes(':')) return 0;
  const halves = ip.split('::');
  if (halves.length > 2) return 0;
  const groups = halves.flatMap((h) => (h === '' ? [] : h.split(':')));
  let width = groups.length;
  if (groups.length > 0 && isV4(groups[groups.length - 1]!)) {
    groups.pop();
    width += 1;
  }
  if (!groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return 0;
  return (halves.length === 2 ? width <= 7 : width === 8) ? 6 : 0;
}
