export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export class NineDeployError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'NineDeployError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static fromBody(status: number, body: unknown): NineDeployError {
    const given = body as { error?: unknown; failures?: unknown } | null;
    // Some routes answer a refusal as plain text, or list what failed instead of an envelope.
    if (typeof given?.error === 'string' && given.error) return new NineDeployError(status, 'unknown_error', given.error);
    if (given?.error === undefined && Array.isArray(given?.failures) && given.failures.length > 0) {
      const failures = given.failures as Array<{ key?: unknown; reason?: unknown } | null>;
      const named = failures.map((f) => (f?.reason ? `${String(f.key)} (${String(f.reason)})` : String(f?.key)));
      return new NineDeployError(status, 'unknown_error', `${failures.length} change(s) could not be made: ${named.join(', ')}`, { failures });
    }
    const err = (body as ApiErrorBody | null)?.error;
    return new NineDeployError(
      status,
      typeof err?.code === 'string' ? err.code : 'unknown_error',
      typeof err?.message === 'string' ? err.message : `Request failed with status ${status}`,
      err?.details,
    );
  }
}
