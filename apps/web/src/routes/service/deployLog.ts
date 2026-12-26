import type { StageId } from '../../components/PipelineStepper.js';

/** One part of a deploy log: the words of a step's marker, or the output between two markers. */
export type LogPart =
  | { kind: 'text'; text: string }
  | { kind: 'step'; stage: StageId | 'ERROR'; state: 'running' | 'success' | 'failed'; detail?: string };

const MARKER = /^.*##\[stage:([A-Z_]+):(running|success|failed)\][^\S\n]*([^\n]*)\n?/gm;

/**
 * A deploy log as steps and output. The pipeline's markers (`##[stage:BUILD:running] …`)
 * are for the stepper; a reader gets one heading where a step begins, and another
 * only when it fails. The closing error marker without words is dropped: the line above it says why. Everything else is kept word for word.
 */
export function logParts(raw: string): LogPart[] {
  const parts: LogPart[] = [];
  const begun = new Set<string>();
  let from = 0;
  const text = (to: number) => {
    if (raw.slice(from, to).trim()) parts.push({ kind: 'text', text: raw.slice(from, to).replace(/\n$/, '') });
  };
  for (const match of raw.matchAll(MARKER)) {
    text(match.index);
    from = match.index + match[0].length;
    const [, stage, state, detail] = match as unknown as [string, StageId | 'ERROR', 'running' | 'success' | 'failed', string];
    if ((state === 'success' && begun.has(stage)) || (stage === 'ERROR' && !detail)) continue;
    begun.add(stage);
    parts.push({ kind: 'step', stage, state, ...(detail ? { detail } : {}) });
  }
  text(raw.length);
  return parts;
}
