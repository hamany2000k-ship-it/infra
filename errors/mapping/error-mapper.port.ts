/**
 * `ErrorMapper` — Errors spec §7. The one authoritative place the four-way
 * `AppError` / `HttpException` / `ZodError` / Unknown branching happens; both
 * `GlobalExceptionFilter` (§8) and `WsExceptionFilter` (§9) call the same
 * instance rather than re-implementing the branching each (Anti-Pattern #5).
 */
import type { ErrorCategory } from '../domain/app-error.js';
import type { ErrorResponseBody } from '../domain/error-response.port.js';

export interface MappedError {
  status: number;
  body: ErrorResponseBody;
  /** `'unknown'` only for §7's fourth case — never for a recognized `HttpException`
   *  with an uncommon status (§19's own metric is specifically about true Unknown). */
  category: ErrorCategory | 'unknown';
  /**
   * Set ONLY when the mapper itself failed (or an `AppError` declared an impossible `httpStatus` — review F-13) and this is its generic-500 fallback. Internal signal for the
   * filters' reporter (logged and counted as `mapperFailures`) — never part of the wire body. Without it a
   * failing mapper (a config stub missing `getEnvironment()`, a hostile exception object) silently turned
   * EVERY error into an unexplained 500.
   */
  mapperFailure?: unknown;
  /** Whole seconds for a `Retry-After` response header — set only for 429 / 503 `AppError`s that declared it. HTTP
   *  filters turn it into the header; it is never part of the wire body (§5 fixes that at four fields). */
  retryAfterSeconds?: number;
}

export interface ErrorMapper {
  mapToErrorResponse(exception: unknown): MappedError;
}
