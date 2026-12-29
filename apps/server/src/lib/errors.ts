/** A typed HTTP error. The global error handler turns it into the API error envelope. */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  /** The message is written for the person at the screen, a 5xx one too. */
  readonly expose = true;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const badRequest = (message = 'Bad request', code = 'bad_request') =>
  new HttpError(400, code, message);
export const unauthorized = (message = 'Unauthorized', code = 'unauthorized') =>
  new HttpError(401, code, message);
export const forbidden = (message = 'Forbidden') => new HttpError(403, 'forbidden', message);
export const notFound = (message = 'Not found') => new HttpError(404, 'not_found', message);
export const conflict = (message = 'Conflict') => new HttpError(409, 'conflict', message);
export const unprocessable = (message = 'Unprocessable entity', code = 'unprocessable_entity') =>
  new HttpError(422, code, message);

/**
 * The agent of a node gave no answer: it is off, or the network is. The error keeps its class and
 * words, which callers sort by, and carries a mark; one that nobody handled becomes `502
 * node_unreachable` with its reason in the API answer instead of "Internal server error".
 */
export const nodeUnreachable = (err: Error): Error => Object.assign(err, { nodeUnreachable: true });
/** The system's own words (`connect ECONNREFUSED …`) hide in `cause`; Node's fetch says only "fetch failed". */
export const networkReason = (err: unknown): string => {
  if (err instanceof Error && err.name === 'TimeoutError') return 'no answer in time';
  // A proxy or a login page that answers in place of the service: "Unexpected token '<'" is about our parser.
  if (err instanceof SyntaxError && /JSON/.test(err.message)) return 'the answer was not JSON (does a proxy or a sign-in page answer instead?)';
  const cause = err instanceof Error ? err.cause : undefined;
  // A name with several addresses fails once for each, in an error without words of its own.
  if (cause instanceof AggregateError && !cause.message && cause.errors.length > 0) return cause.errors.map((e: unknown) => networkReason(e)).join(', ');
  return cause instanceof Error && cause.message ? cause.message : err instanceof Error ? err.message : String(err);
};
export const isNodeUnreachable = (err: unknown): boolean => (err as { nodeUnreachable?: unknown } | null)?.nodeUnreachable === true;

/** drizzle-orm throws a plain Error for an update without a single column: the caller sent nothing to change. */
export const isEmptyUpdate = (err: unknown): boolean => err instanceof Error && err.message === 'No values to set';

/**
 * True when `err` is a SQLite unique-constraint violation whose text matches
 * `pattern`. drizzle-orm wraps driver errors in DrizzleQueryError ("Failed
 * query: …") with the SQLite text on `cause` (as deployQueue.ts unwraps), so
 * both are checked. SQLite names the columns ("t.a, t.b"), not the index.
 */
export const isUniqueViolation = (err: unknown, pattern: RegExp = /UNIQUE constraint/): boolean =>
  [err, err instanceof Error ? err.cause : undefined].some((e) => e instanceof Error && pattern.test(e.message));

/**
 * Parse a route-param id into a positive integer. Throws 400 (not 404) on
 * malformed input so an id like `abc` produces a clear validation error
 * instead of silently becoming NaN and yielding a misleading "not found".
 */
export const parseId = (value: string, message = 'Invalid id parameter'): number => {
  // r260: canonical decimal only. `Number()` alone accepted `1e0`, `0x1`,
  // `+1` and `1.0`, which let a path name a resource in a form the API-token
  // scope classifier did not recognise (see ROUTE_SCOPE_OVERRIDES).
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw badRequest(message, 'invalid_id');
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw badRequest(message, 'invalid_id');
  return n;
};
