import type { HelpTopic } from './types.js';

/** Case and accent do not matter: "guvenlik" finds "Güvenlik", "IMAJ" finds "imaj". */
export function foldText(text: string): string {
  return text
    .replace(/[ıİ]/g, 'i')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '');
}

const MAX_RESULTS = 12;

/**
 * The topics that contain every word of `query`: those with a word in the
 * title first, then those that mention it in the summary, then in the text.
 */
export function searchHelp(topics: Record<string, HelpTopic>, query: string): Array<{ id: string; topic: HelpTopic }> {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const found: Array<{ id: string; topic: HelpTopic; rank: number }> = [];
  for (const [id, topic] of Object.entries(topics)) {
    const title = foldText(topic.title);
    const summary = foldText(topic.summary);
    const text = foldText(
      topic.sections
        .flatMap((s) => [s.heading, ...(s.body ?? []), ...(s.steps ?? []), ...(s.bullets ?? []), s.tip ?? ''])
        .join(' '),
    );
    if (!words.every((w) => title.includes(w) || summary.includes(w) || text.includes(w))) continue;
    const rank = words.some((w) => title.includes(w)) ? 0 : words.some((w) => summary.includes(w)) ? 1 : 2;
    found.push({ id, topic, rank });
  }
  return found.sort((a, b) => a.rank - b.rank).slice(0, MAX_RESULTS);
}
