import { useCallback } from 'react';
import { useLocale } from './i18n.js';

const STEPS: Array<[limit: number, seconds: number, unit: Intl.RelativeTimeFormatUnit]> = [
  [3600, 60, 'minute'], [86_400, 3600, 'hour'], [2_592_000, 86_400, 'day'], [31_536_000, 2_592_000, 'month'], [Number.POSITIVE_INFINITY, 31_536_000, 'year'],
];

/** "5 minutes ago" in the panel's language. */
export function useAgo(): (at: string | number | Date) => string {
  const { locale } = useLocale();
  return useCallback((at) => {
    const ms = new Date(at).getTime();
    if (!Number.isFinite(ms)) return '—';
    const seconds = Math.max(0, (Date.now() - ms) / 1000);
    const words = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    if (seconds < 45) return words.format(0, 'second');
    const [, size, unit] = STEPS.find(([limit]) => seconds < limit)!;
    return words.format(-Math.max(1, Math.round(seconds / size)), unit);
  }, [locale]);
}
