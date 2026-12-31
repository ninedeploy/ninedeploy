import { parseLimit } from './format.js';

/** Match the payload conversions. Only an explicit zero or a blank may remove a limit. */
export function wouldClearLimit(cores: string, shares: string, memory: string): boolean {
  const cap = parseLimit(cores);
  if (cap != null && /[1-9]/.test(cores) && Math.round(cap * 1000) === 0) return true;
  return [shares, memory].some((text) => {
    const value = parseLimit(text);
    return value != null && /[1-9]/.test(text) && Math.trunc(value) === 0;
  });
}
