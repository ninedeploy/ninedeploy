import { badRequest, HttpError, isNodeUnreachable } from './errors.js';

const SAYS_WHY = /error|denied|refused|no such|not found|does not exist|cannot|could not|unable|failed|timed? ?out|no space/i;

/**
 * Follows what a database's command prints, to name the reason when it fails:
 * "exited with code 1" alone tells nobody whether the image, the registry or
 * the disk was the trouble.
 */
export function databaseLog(logger: { info: (at: object, line: string) => void; warn: (at: object, line: string) => void }): {
  log: (line: string) => void;
  failed: (what: string, err: unknown, advice?: string) => Error;
} {
  let why = '';
  return {
    log: (line) => {
      logger.info({ component: 'database' }, line);
      // A server that refuses a statement may repeat it, with the password in it.
      if (SAYS_WHY.test(line) && !/password\s*[=']/i.test(line)) why = line.trim();
    },
    failed: (what, err, advice) => {
      // An answer already written for the person, and a silent node, keep their own.
      if (err instanceof HttpError || isNodeUnreachable(err)) return err as Error;
      // Answered as a 400, which the request log does not keep.
      logger.warn({ component: 'database', err }, what);
      const said = err instanceof Error ? err.message : String(err);
      // An agent's refusal carries its own words inside: `agent docker.restart failed (400): {"error":{"message":"…"}}`.
      const inner = /"message":"((?:[^"\\]|\\.)*)"/.exec(said)?.[1];
      const text = inner ? inner.replace(/\\(.)/g, '$1') : said;
      return badRequest(`${what}: ${text}${why && !text.includes(why) ? `: ${why.slice(0, 300)}` : ''}${advice ? `. ${advice}` : ''}`);
    },
  };
}
