/**
 * `ErrorMapperService` — Errors spec §7 (the four-way branch), §10 (dev/prod
 * split), §5 (`traceId` population). The one implementation both filters share.
 */
import { Inject, Injectable } from '@nestjs/common';
import { HttpException } from '@nestjs/common';
import { ZodError } from 'zod';
import { CONFIG_SERVICE, type ConfigService } from '../../config/index.js';
import { AppError } from '../domain/app-error.js';
import type { FieldError } from '../domain/app-error.js';
import type { ErrorResponseBody } from '../domain/error-response.port.js';
import { mapHttpExceptionStatus } from './http-exception-status.map.js';
import type { ErrorMapper, MappedError } from './error-mapper.port.js';
import { getTraceContext, deriveContext } from '../../tracing/index.js';

const UNKNOWN_MESSAGE = 'Internal server error';
const GENERIC_4XX_MESSAGE = 'Request could not be processed';
const ZOD_MESSAGE = 'Validation failed';

/** Upper bound on `details` entries / message length sent to a client. 5000 invalid array items
 *  used to produce a 300 KB 400 response (and a 300 KB log payload) from a ~50 KB request. */
const MAX_FIELD_ERRORS = 50;
const MAX_CLIENT_MESSAGE_CHARS = 1_000;

/** A 5xx `HttpException`'s own message is server-side text (`'Redis node 10.0.3.4 refused'`,
 *  `'SELECT … failed'`, a library's internal wording) — outside development it is replaced by a
 *  fixed, status-appropriate one. The real message is still LOGGED. */
const GENERIC_5XX_MESSAGES: ReadonlyMap<number, string> = new Map([
  [501, 'Not implemented'],
  [502, 'Bad gateway'],
  [503, 'Service unavailable'],
  [504, 'Gateway timeout'],
]);

/** A status that can legitimately be sent as an HTTP ERROR. A subclass that sets
 *  `httpStatus = 200` (or a string / NaN) used to produce `200 OK` with an error body. */
function normalizeStatus(status: unknown): number {
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599
    ? status
    : 500;
}

const clip = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, max)}…` : s;

/** The message a client gets for an `AppError` whose own message must not be shown (see `AppError.exposeMessage`). */
function genericMessage(status: number): string {
  return status >= 500
    ? (GENERIC_5XX_MESSAGES.get(status) ?? UNKNOWN_MESSAGE)
    : GENERIC_4XX_MESSAGE;
}

/** Upper bound on the SERIALIZED size of `details` sent to a client. The 50-entry cap bounds an array of
 *  FieldErrors but not a free-form object (`{ user }`, a pasted driver result): 8 KB is far above any
 *  legitimate validation payload and far below anything that amplifies a request into a large response. */
const MAX_DETAILS_BYTES = 8 * 1024;

const isFieldErrorLike = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && 'path' in e && 'message' in e;

const omittedMarker = (n: number): FieldError => ({
  path: '',
  message: `${n} more errors omitted`,
});

/** Caps an array of details at `MAX_FIELD_ERRORS` entries; leaves any other `details` shape untouched.
 *  The `N more errors omitted` marker is appended only to FieldError-shaped arrays — appending a
 *  `{ path, message }` object to an array of strings or ids would corrupt the caller's own shape. */
function capDetails(details: unknown): unknown {
  if (!Array.isArray(details) || details.length <= MAX_FIELD_ERRORS)
    return details;
  const head = details.slice(0, MAX_FIELD_ERRORS);
  return details.every(isFieldErrorLike)
    ? [...head, omittedMarker(details.length - MAX_FIELD_ERRORS)]
    : head;
}

/** UTF-8 bytes of the JSON form of `value`, or `undefined` when it cannot be serialized (circular, BigInt).
 *  Bytes, not `.length`: an Arabic or emoji-heavy message is 2–4 bytes per UTF-16 unit, and the cap exists to bound
 *  what goes on the wire. */
function jsonBytes(value: unknown): number | undefined {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return undefined;
  }
}

/** Bounds the serialized size of client-bound `details`. An array keeps as many leading entries as fit; any
 *  other shape that does not fit is replaced by `{ truncated: true }`. A value that cannot be serialized at
 *  all (circular, BigInt) is returned untouched — the filter's own fallback drops it at send time. */
function limitDetailsBytes(details: unknown): unknown {
  const total = jsonBytes(details);
  if (total === undefined || total <= MAX_DETAILS_BYTES) return details;
  if (!Array.isArray(details)) return { truncated: true };
  const kept: unknown[] = [];
  let used = 2;
  for (const entry of details as unknown[]) {
    const size = (jsonBytes(entry) ?? MAX_DETAILS_BYTES) + 1; // an entry that cannot be serialized never fits
    if (used + size > MAX_DETAILS_BYTES - 120) break; // 120 bytes of headroom for the marker
    kept.push(entry);
    used += size;
  }
  return details.every(isFieldErrorLike)
    ? [...kept, omittedMarker(details.length - kept.length)]
    : kept;
}

/** `http-errors` / body-parser / multer-style client errors that are NOT Nest `HttpException`s
 *  (they carry a numeric `status`/`statusCode` and `expose: true`) used to fall into the
 *  "Unknown" bucket: a 413 or a malformed-JSON 400 raised outside Nest's own pipeline was
 *  reported as `500 INTERNAL_ERROR` and counted as an un-classified bug. */
function httpErrorLikeStatus(exception: unknown): number | undefined {
  if (typeof exception !== 'object' || exception === null) return undefined;
  const e = exception as {
    status?: unknown;
    statusCode?: unknown;
    expose?: unknown;
  };
  const status = e.status ?? e.statusCode;
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    e.expose === true
    ? status
    : undefined;
}

/** `['author', 'email']` → `'author.email'`; `['tags', 0]` → `'tags.0'`; `[]` → `''` (§7 point 3). */
function joinZodPath(path: ReadonlyArray<PropertyKey>): string {
  // zod/v4 paths are `PropertyKey[]` — a symbol key makes `Array.prototype.join` THROW.
  return path.map((p) => String(p)).join('.');
}

/** A per-issue cap. Zod's own messages for `invalid_enum_value` / `invalid_literal` / `unrecognized_keys`
 *  QUOTE the offending input: a 90 KB string in an enum field produced a 90 KB `details[].message`
 *  (reproduced) — attacker-chosen content reflected back, bounded only by the body limit. */
const MAX_ISSUE_MESSAGE_CHARS = 200;
const MAX_ISSUE_PATH_CHARS = 200;

/** Maps at most `MAX_FIELD_ERRORS` issues (a body with 5000 invalid items must not cost 5000 clip/join calls
 *  just to discard 4950 of them), then appends the `N more errors omitted` marker. */
function flattenZodIssues(issues: readonly ZodIssueLike[]): FieldError[] {
  const flat = issues.slice(0, MAX_FIELD_ERRORS).map((issue) => ({
    path: clip(joinZodPath(issue.path), MAX_ISSUE_PATH_CHARS),
    message: clip(String(issue.message), MAX_ISSUE_MESSAGE_CHARS),
  }));
  return issues.length > MAX_FIELD_ERRORS
    ? [...flat, omittedMarker(issues.length - MAX_FIELD_ERRORS)]
    : flat;
}

/** The two fields of a Zod issue this module reads. Zod 4's `$ZodIssue` and Zod 3's `ZodIssue` both satisfy it. */
interface ZodIssueLike {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
}

/** Every `name` Zod gives its error classes: `ZodError` (zod 3, and zod 4's classic API) and `$ZodError` (the
 *  `zod/v4/core` and `zod/mini` classes). */
const ZOD_ERROR_NAMES: ReadonlySet<unknown> = new Set([
  'ZodError',
  '$ZodError',
]);

/**
 * Recognises a ZodError WITHOUT depending on class identity. `instanceof ZodError` is false for an error
 * constructed by ANOTHER COPY of zod — a duplicated dependency (pnpm / monorepo / a library that bundles its own),
 * or by zod 4's own sibling classes: the error a classic schema throws is `instanceof ZodError`, but one thrown by
 * `zod/mini` or `zod/v4/core` is a `$ZodError` that is not. Such an error fell through to the Unknown case: a plain
 * client mistake became `500 INTERNAL_ERROR` and was logged at ERROR (reproduced). What is stable across all of them
 * is the contract — a `name` in `ZOD_ERROR_NAMES` and an `issues` array of `{ path, message }`.
 */
function isZodErrorLike(e: unknown): e is { issues: ZodIssueLike[] } {
  if (e instanceof ZodError) return true;
  if (typeof e !== 'object' || e === null) return false;
  const c = e as { name?: unknown; issues?: unknown };
  return ZOD_ERROR_NAMES.has(c.name) && Array.isArray(c.issues);
}

/**
 * The ONE thing that makes a ZodError a CLIENT mistake: it was raised while validating the incoming request.
 * Validation's pipe (and API Infrastructure's pagination decorators) set this non-enumerable flag on the very
 * error instance they throw. They may not import Errors, so the contract is this string property — pinned on
 * both sides by `integration/validation-pipe.integration.spec.ts`.
 *
 * A ZodError WITHOUT the flag came from application code — `schema.parse(upstreamResponse)`, a DB row, a job
 * payload — i.e. a server-side defect. It used to be reported as `400 VALIDATION_ERROR`, logged at INFO and kept
 * out of `errorsByCategory.unknown`, so a broken integration looked like a user typo. It is now Unknown: 500,
 * ERROR with the real issues in the log, counted as a bug.
 */
export const REQUEST_VALIDATION_FLAG = 'requestValidation';

function isRequestValidationError(e: { issues: ZodIssueLike[] }): boolean {
  return (
    (e as unknown as Record<string, unknown>)[REQUEST_VALIDATION_FLAG] === true
  );
}

/** Nest's `HttpException.getResponse()` returns either a plain string or an object whose
 *  `message` is a string OR a string array (Nest's own built-ins, e.g. `BadRequestException`
 *  with an array of validation messages) — §7 point 2 asks for both string and object shapes
 *  to be handled; an array is joined into one string since the wire body's `message` is
 *  always a single string (§5). */
function extractHttpExceptionMessage(exception: HttpException): string {
  const response = exception.getResponse();
  if (typeof response === 'string') return response;
  if (response && typeof response === 'object') {
    const message = (response as { message?: unknown }).message;
    if (typeof message === 'string') return message;
    if (Array.isArray(message))
      return message
        .filter((m): m is string => typeof m === 'string')
        .join('; ');
  }
  return exception.message;
}

/** The Unknown-case `details` shape for the WIRE RESPONSE (§10) — a small, self-contained
 *  helper distinct from Logger's own serialization (§11), which governs the LOG LINE, not
 *  the HTTP body. Never used when `isProduction()` is true. */
function devDetails(
  exception: unknown,
  includeStack: boolean,
): { name: string; message: string; stack?: string } {
  if (exception instanceof Error) {
    return {
      name: exception.name,
      message: exception.message,
      ...(includeStack && typeof exception.stack === 'string'
        ? { stack: exception.stack }
        : {}),
    };
  }
  return { name: 'NonError', message: safeString(exception) };
}

function safeString(value: unknown): string {
  try {
    return typeof value === 'string'
      ? value
      : (JSON.stringify(value) ?? String(value));
  } catch {
    return String(value);
  }
}

/** The id a client can quote to support. `getTraceContext()` is the request's own context; outside one (an error
 *  raised before the tracing middleware ran, or on a path it does not cover) the active OTel span is still the right
 *  answer, which is what `deriveContext()` reads. Never throws and never returns a placeholder (§5). */
function currentTraceId(): string | undefined {
  try {
    return getTraceContext()?.traceId ?? deriveContext().traceId;
  } catch {
    return undefined;
  }
}

/** A `Retry-After` value a client can act on: whole seconds, 0 – 1 day. Anything else is dropped rather than sent. */
const MAX_RETRY_AFTER_SECONDS = 86_400;
function retryAfterOf(status: number, declared: unknown): number | undefined {
  if (status !== 429 && status !== 503) return undefined;
  if (
    typeof declared !== 'number' ||
    !Number.isFinite(declared) ||
    declared < 0
  )
    return undefined;
  return Math.min(Math.ceil(declared), MAX_RETRY_AFTER_SECONDS);
}

/**
 * Nest's `WsException` — what a gateway throws on purpose to reject a client message. Recognised structurally (the
 * prototype chain contains a class named `WsException`, and it has `getError()`), because `@nestjs/websockets` is an
 * optional peer of this module: an application with no gateways must not need it installed.
 *
 * Returns the message to show, or `undefined` when this is not a `WsException` — or is one wrapping an `Error`
 * (`new WsException(err)`), which Nest itself treats as an unknown failure rather than echoing it to the client.
 */
function wsExceptionMessage(exception: unknown): string | undefined {
  if (!(exception instanceof Error)) return undefined;
  let isWsException = false;
  for (
    let proto: unknown = Object.getPrototypeOf(exception);
    proto !== null && proto !== Object.prototype;
  ) {
    if (
      (proto as { constructor?: { name?: unknown } }).constructor?.name ===
      'WsException'
    ) {
      isWsException = true;
      break;
    }
    proto = Object.getPrototypeOf(proto);
  }
  const getError = (exception as { getError?: unknown }).getError;
  if (!isWsException || typeof getError !== 'function') return undefined;
  const error: unknown = getError.call(exception);
  if (error instanceof Error) return undefined;
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return GENERIC_4XX_MESSAGE;
}

@Injectable()
export class ErrorMapperService implements ErrorMapper {
  constructor(@Inject(CONFIG_SERVICE) private readonly config: ConfigService) {}

  /**
   * Never throws. The mapper runs INSIDE the exception filter: if it threw (an exception whose
   * `getResponse()`/`message` getter throws, a hostile object), the original error would be
   * replaced by the mapper's own failure and the client would get nothing useful.
   */
  mapToErrorResponse(exception: unknown): MappedError {
    try {
      return this.map(exception);
    } catch (mapperFailure) {
      const traceId = currentTraceId(); // the one failure a client most needs to quote must still carry the id
      return {
        status: 500,
        body: {
          code: 'INTERNAL_ERROR',
          message: UNKNOWN_MESSAGE,
          ...(traceId !== undefined ? { traceId } : {}),
        },
        category: 'unknown',
        mapperFailure, // surfaced (logged + counted) by the filters' reporter — never silent
      };
    }
  }

  /** Development / test only: dev conveniences (internal messages, `details` on 5xx, `name`+`message`
   *  of unknown errors). Deliberately NOT "everything except production": `staging`, previews and a
   *  mis-set NODE_ENV are routinely internet-reachable, and they used to receive full stack traces. */
  private exposeInternals(): boolean {
    const env = this.config.getEnvironment();
    return env === 'development' || env === 'test';
  }

  /** Stack traces only in `development` — never in `test`, never anywhere else. */
  private exposeStack(): boolean {
    return this.config.getEnvironment() === 'development';
  }

  private map(exception: unknown): MappedError {
    const traceId = currentTraceId();
    const withTrace = (body: ErrorResponseBody): ErrorResponseBody => {
      if (traceId !== undefined) body.traceId = traceId;
      return body;
    };

    // ── case 1: AppError (or a domain subclass, §12) ──────────────────────────
    if (exception instanceof AppError) {
      const declaredStatus: unknown = exception.httpStatus;
      const status = normalizeStatus(declaredStatus);
      if (status !== declaredStatus) {
        // review F-13. A subclass that declares an impossible `httpStatus` (200, NaN, a string — TypeScript only
        // blocks it when the field is a literal) used to be sent as a 500 that still carried the subclass's own
        // `code` and `category`: a body claiming `POST_NOT_FOUND` on a 500, counted under `domain`. The status is
        // the one field a client and a dashboard trust, so none of the classification that rides with it can be
        // trusted either: answer as Unknown, and say so (rate-limited ERROR + `mapperFailures`). The subclass's
        // own code stays in the LOG, which receives the original exception.
        return {
          status: 500,
          body: withTrace({ code: 'INTERNAL_ERROR', message: UNKNOWN_MESSAGE }),
          category: 'unknown',
          mapperFailure: new Error(
            `AppError subclass ${exception.constructor.name} (code ${String(exception.code)}) declares an invalid httpStatus: ${String(declaredStatus)}`,
          ),
        };
      }
      const internals = this.exposeInternals();
      const body: ErrorResponseBody = {
        code: String(exception.code),
        // A 5xx message is server-side text unless the subclass opts in (AppError.exposeMessage);
        // the real one is still logged. 4xx messages are authored for the client and pass through.
        message:
          exception.exposeMessage || internals
            ? clip(String(exception.message), MAX_CLIENT_MESSAGE_CHARS)
            : genericMessage(status),
      };
      // `details` is client-visible for client errors only (see AppError.exposeDetails) —
      // a 503 carrying `{ host, password }` used to return both verbatim. `exposeDetails` decides WHETHER; what is
      // sent is the error's own projection (`toClientDetails`, an allow-list by default), capped by entry count AND
      // serialized size. The one exception is a 5xx in development / test, where the raw `details` are returned as a
      // debugging aid: client errors always go through the projection in EVERY environment, so a leak through a
      // careless `details` shows up in development instead of first being seen in production.
      if (
        exception.details !== undefined &&
        (exception.exposeDetails || internals)
      ) {
        const clientDetails = exception.exposeDetails
          ? exception.toClientDetails()
          : exception.details;
        if (clientDetails !== undefined)
          body.details = limitDetailsBytes(capDetails(clientDetails));
      }
      const retryAfterSeconds = retryAfterOf(
        status,
        exception.retryAfterSeconds,
      );
      return {
        status,
        body: withTrace(body),
        category: exception.category,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
    }

    // ── case 2: Nest's own HttpException tree ─────────────────────────────────
    // `details` contract (review F-16): `VALIDATION_ERROR` carries `details` ONLY when the source had field-level
    // information — a `ValidationError` or a request-origin ZodError (case 1 / 3). An HttpException 400
    // (`BadRequestException`) has none, so its body has no `details` key. Clients must treat `details` as optional
    // for EVERY code; `code` is the stable discriminator. Pinned by hardening.spec.ts H-11.
    if (exception instanceof HttpException) {
      const status = normalizeStatus(exception.getStatus());
      const { code, category } = mapHttpExceptionStatus(status);
      let message = extractHttpExceptionMessage(exception);
      if (status >= 500 && !this.exposeInternals())
        message = GENERIC_5XX_MESSAGES.get(status) ?? UNKNOWN_MESSAGE;
      return {
        status,
        body: withTrace({
          code,
          message: clip(message, MAX_CLIENT_MESSAGE_CHARS),
        }),
        category,
      };
    }

    // ── case 2a: a gateway's own `WsException` — a deliberate rejection of a client message ──────────────────
    // Same outcome as a `BadRequestException` (400 / VALIDATION_ERROR, no `details`): the wire body is fixed at four
    // fields (§5), so whatever object the gateway attached to the exception is NOT forwarded — only its message.
    // Without this a `throw new WsException('not allowed')` fell to Unknown: 500, an ERROR log with a stack, and a
    // bump of `errorsByCategory.unknown` — a "real bug" signal for an error the application raised on purpose.
    const wsMessage = wsExceptionMessage(exception);
    if (wsMessage !== undefined) {
      const { code, category } = mapHttpExceptionStatus(400);
      return {
        status: 400,
        body: withTrace({
          code,
          message: clip(wsMessage, MAX_CLIENT_MESSAGE_CHARS),
        }),
        category,
      };
    }

    // ── case 2b: http-errors-style client error raised outside Nest's pipeline ──
    const likeStatus = httpErrorLikeStatus(exception);
    if (likeStatus !== undefined) {
      const { code, category } = mapHttpExceptionStatus(likeStatus);
      const likeMessage = (exception as { message?: unknown }).message;
      return {
        status: likeStatus,
        body: withTrace({
          code,
          message: clip(
            typeof likeMessage === 'string' ? likeMessage : '',
            MAX_CLIENT_MESSAGE_CHARS,
          ), // an object message would stringify to "[object Object]"
        }),
        category,
      };
    }

    // ── case 3: a ZodError raised while validating the REQUEST ───────────────────
    // (an unflagged ZodError is application code failing to parse something internal → case 4)
    if (isZodErrorLike(exception) && isRequestValidationError(exception)) {
      return {
        status: 400,
        body: withTrace({
          code: 'VALIDATION_ERROR',
          message: ZOD_MESSAGE,
          details: flattenZodIssues(exception.issues),
        }),
        category: 'validation',
      };
    }

    // ── case 4: Unknown — never a class, always this fallback (§3) ────────────
    const body: ErrorResponseBody = {
      code: 'INTERNAL_ERROR',
      message: UNKNOWN_MESSAGE,
    };
    if (this.exposeInternals())
      body.details = devDetails(exception, this.exposeStack());
    return { status: 500, body: withTrace(body), category: 'unknown' };
  }
}
