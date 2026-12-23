import { useEffect, useState } from 'react';
import { useLocale } from '../lib/i18n.js';
import { HELP_TOPICS } from './content.js';
import type { HelpTopic } from './types.js';

type Topics = Record<string, HelpTopic>;

/** Kept after the first load, so opening the panel again shows it at once. */
let turkish: Topics | null = null;

/**
 * The help topics in the interface language, or null while the Turkish ones
 * load. They are a chunk of their own, fetched the first time the panel is
 * open in Turkish: an English panel never downloads them. If the chunk cannot
 * be fetched, the English topics are shown.
 */
export function useHelpTopics(open: boolean): Topics | null {
  const { locale } = useLocale();
  const [loaded, setLoaded] = useState<Topics | null>(turkish);
  const wanted = open && locale === 'tr';

  useEffect(() => {
    if (!wanted || loaded) return;
    let stale = false;
    import('./tr/index.js')
      .then((m) => {
        turkish = m.HELP_TOPICS_TR;
        if (!stale) setLoaded(turkish);
      })
      .catch(() => {
        if (!stale) setLoaded(HELP_TOPICS);
      });
    return () => {
      stale = true;
    };
  }, [wanted, loaded]);

  return locale === 'tr' ? loaded : HELP_TOPICS;
}
