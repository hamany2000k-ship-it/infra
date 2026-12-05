/**
 * The `AppError` hierarchy — Errors spec §3, §4, §6.
 *
 * One unified base, three throwable categories (domain / validation /
 * infrastructure) — "Unknown" is deliberately NOT a fourth class here; it is
 * whatever the mapper (§7) catches that is not `instanceof AppError`. You
 * cannot construct an Unknown on purpose, which is exactly what makes it a
 * trustworthy signal in metrics (§19) rather than a bucket anyone could throw
 * into by mistake.
 *
 * `code`/`httpStatus`/`category`/`retryable` are `readonly` FIELDS, never
 * constructor parameters — so a domain subclass (§12) can override just
 * `code` while inheriting everything else unchanged (Anti-Pattern #8: a
 * subclass overriding `httpStatus`/`category`/`retryable` "just this once" is
 * exactly what this shape is designed to make awkward to do by accident).
 *
 * `code` is explicitly typed `string` on every concrete row below (not left to
 * infer as the narrower string-literal type TypeScript would otherwise pick
 * for a `readonly` field with a literal initializer) — that's what lets §12's
 * subclasses legally override it to a different string. `httpStatus` and
 * `category` are deliberately left to infer as literals: TypeScript then
 * REJECTS a subclass trying to override either to a different value, turning
 * Anti-Pattern #8 into a compile error rather than a code-review reminder.
 */

export type ErrorCategory = 'domain' | 'validation' | 'infrastructure';

export interface AppErrorOptions {
  /** The underlying error being wrapped (a driver/SDK error, a lower-layer AppError). Preserved
   *  on `Error.cause` so the Logger's cause-chain serialization (§11) and Sentry see the REAL
   *  root cause — previously wrapping `new ServiceUnavailableError('db down')` around the
   *  driver error threw that cause away. Never sent to the client. */
  cause?: unknown;
  /** How long the client should wait before retrying, in whole seconds. Becomes the `Retry-After` response header
   *  (HTTP only — the wire body stays the four fixed fields) and is honoured for 429 and 503 only; anything else is
   *  ignored. Not a field of the body on purpose: a header is where every HTTP client and gateway already looks. */
  retryAfterSeconds?: number;
}

export abstract class AppError extends Error {
  abstract readonly category: ErrorCategory;
  abstract readonly code: string;
  abstract readonly httpStatus: number;
  readonly retryable: boolean = false;
  readonly details?: unknown;
  /** See `AppErrorOptions.retryAfterSeconds`. */
  readonly retryAfterSeconds?: number;

  constructor(message: string, details?: unknown, options?: AppErrorOptions) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.details = details;
    if (options?.retryAfterSeconds !== undefined)
      this.retryAfterSeconds = options.retryAfterSeconds;
    // `Error.prototype.name` is "Error", so every subclass used to log, group in Sentry and
    // count as just "Error" — the class name IS the most useful field in an error log line.
    // Non-enumerable so it never leaks into JSON.stringify(err) / extra-field serialization.
    Object.defineProperty(this, 'name', {
      value: new.target.name,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }

  /**
   * Whether `details` may be sent to the CLIENT. Default: only for client errors (< 500).
   * `details` on a 5xx is by nature server-side context (hosts, ids, driver output) — it is
   * always LOGGED, never returned, unless a subclass deliberately opts in by overriding this.
   */
  get exposeDetails(): boolean {
    return this.httpStatus < 500;
  }

  /**
   * Whether `message` may be sent to the CLIENT as written. Default: only for client errors (< 500).
   *
   * A 5xx message is server-side text by default — `Redis ${host}: ${driverError.message}` is one
   * careless template literal away from leaking topology, SQL or a library's internals to the internet.
   * Outside development/test the mapper therefore replaces the message of a 5xx `AppError` with a fixed,
   * status-appropriate one (`503 → 'Service unavailable'`); the real message is still LOGGED, and the
   * stable `code` (e.g. `DATABASE_UNAVAILABLE`) remains the client-facing contract. A subclass whose
   * 5xx message is deliberately written for end users may opt in by overriding this getter.
   */
  get exposeMessage(): boolean {
    return this.httpStatus < 500;
  }

  /**
   * The `details` value the CLIENT receives when `exposeDetails` allows it (the LOG always gets the full
   * `details`, and the Logger redacts it).
   *
   * Default: an ALLOW-LIST. Only field-level issues — an array of `{ path, message }` — reach the client, and each
   * entry is rebuilt from exactly those two string fields, so anything else riding along on an entry is dropped. Any
   * other shape (`{ user }`, `{ postId, owner }`, a driver result, a string) is NOT sent.
   *
   * Why not "send whatever the author passed"? `details` is also where call sites put diagnostics for the log, and
   * the cost of a careless `new ConflictError('exists', { user })` is a PII-bearing object in a browser — a leak that
   * no test of the happy path would ever see. Sending nothing by default makes the safe behaviour the easy one; a
   * subclass that WANTS to expose structured data says so, once, by projecting exactly the fields it means to:
   *
   *     override toClientDetails() { return { postId: (this.details as { postId: string }).postId }; }
   *
   * The mapper still caps whatever is returned (entry count and serialized size).
   */
  toClientDetails(): unknown {
    return fieldErrorsOf(this.details);
  }
}

/** The `{ path, message }` entries of `details` — and nothing else about them — or `undefined` when there are none. */
function fieldErrorsOf(details: unknown): FieldError[] | undefined {
  if (!Array.isArray(details)) return undefined;
  const entries: FieldError[] = [];
  for (const entry of details as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { path, message } = entry as { path?: unknown; message?: unknown };
    if (typeof path === 'string' && typeof message === 'string')
      entries.push({ path, message });
  }
  return entries.length > 0 ? entries : undefined;
}

// ── Domain (§4, §6) ───────────────────────────────────────────────────────────
export abstract class DomainError extends AppError {
  readonly category = 'domain' as const;
}

export class NotFoundError extends DomainError {
  readonly code: string = 'NOT_FOUND';
  readonly httpStatus = 404;
}

export class ConflictError extends DomainError {
  readonly code: string = 'CONFLICT';
  readonly httpStatus = 409;
}

/** The resource existed and is permanently gone (deleted account, expired link) — 410, distinct from 404. */
export class GoneError extends DomainError {
  readonly code: string = 'GONE';
  readonly httpStatus = 410;
}

/** A conditional request's precondition failed (`If-Match` / ETag / optimistic-lock version) — 412. */
export class PreconditionFailedError extends DomainError {
  readonly code: string = 'PRECONDITION_FAILED';
  readonly httpStatus = 412;
}

// ── Validation (§4, §6) ────────────────────────────────────────────────────────
export interface FieldError {
  path: string;
  message: string;
}

export class ValidationError extends AppError {
  readonly category = 'validation' as const;
  readonly code: string = 'VALIDATION_ERROR';
  readonly httpStatus = 400;
  declare readonly details: FieldError[];

  constructor(
    message: string,
    details: FieldError[],
    options?: AppErrorOptions,
  ) {
    super(message, details, options);
  }
}

/**
 * The request is well-formed and passed validation, but a business rule rejects it (insufficient
 * balance, a state transition that is not allowed) — 422. Category `validation`, matching the
 * mapper's own fallback table for a bare 422 `HttpException`, so both paths report identically.
 * Unlike `ValidationError`, `details` is optional and free-form.
 */
export class UnprocessableEntityError extends AppError {
  readonly category = 'validation' as const;
  readonly code: string = 'UNPROCESSABLE_ENTITY';
  readonly httpStatus = 422;

  /** The one built-in whose `details` ARE the client-facing payload (`{ reason: 'INSUFFICIENT_BALANCE', required: 100 }`),
   *  which is why it is the class to throw when a business rule needs to explain itself. Everything the author puts
   *  in `details` is sent (still capped by the mapper) — keep diagnostics for the log in `cause`, not here. */
  override toClientDetails(): unknown {
    return this.details;
  }
}

// ── Infrastructure (§4, §6) ────────────────────────────────────────────────────
export abstract class InfrastructureError extends AppError {
  readonly category = 'infrastructure' as const;
}

export class UnauthorizedError extends InfrastructureError {
  readonly code: string = 'UNAUTHORIZED';
  readonly httpStatus = 401;
}

export class ForbiddenError extends InfrastructureError {
  readonly code: string = 'FORBIDDEN';
  readonly httpStatus = 403;
}

export class RateLimitedError extends InfrastructureError {
  readonly code: string = 'RATE_LIMITED';
  readonly httpStatus = 429;
  override readonly retryable = true;
}

export class ServiceUnavailableError extends InfrastructureError {
  readonly code: string = 'SERVICE_UNAVAILABLE';
  readonly httpStatus = 503;
  override readonly retryable = true;
}

export class TimeoutError extends InfrastructureError {
  readonly code: string = 'TIMEOUT';
  readonly httpStatus = 504;
  override readonly retryable = true;
}

/** An upstream/third-party service answered with an invalid response or an error — 502 (retryable). */
export class BadGatewayError extends InfrastructureError {
  readonly code: string = 'BAD_GATEWAY';
  readonly httpStatus = 502;
  override readonly retryable = true;
}
