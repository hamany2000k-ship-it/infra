# Errors Module

The single place where **every failure in the application becomes a classified, safe, observable response**.
Domain code throws a typed error; this module turns anything that is thrown into one stable wire body, decides what the
client may see, logs it once at the right level, counts it, and marks the failing trace span.

- **Layer:** 1 (Platform), alongside HTTP, Validation, Security and API Infrastructure.
- **Depends on:** Config, Tracing, Logger (Layer 0), Node built-ins, `@nestjs/*`, `zod` (types only for recognition).
- **Depended on by:** every module that throws (via `index.ts`), and a future Metrics module (via a DI token).
- **Companion document:** `ERRORS_MODULE_GUIDE.md` (how to *use* it from a domain). This README explains *what it is,
  how it works inside, why it is built this way, and how to test, operate and extend it.*

---

## Table of contents

1. [What it does and what it does not](#1-what-it-does-and-what-it-does-not)
2. [Quick start](#2-quick-start)
3. [Architecture](#3-architecture)
4. [Folder structure and file reference](#4-folder-structure-and-file-reference)
5. [Public API reference](#5-public-api-reference)
6. [Behaviour reference](#6-behaviour-reference)
7. [The reporting pipeline](#7-the-reporting-pipeline)
8. [The HTTP and WebSocket filters](#8-the-http-and-websocket-filters)
9. [Configuration and environment](#9-configuration-and-environment)
10. [Safety guarantees and security model](#10-safety-guarantees-and-security-model)
11. [Performance and scalability](#11-performance-and-scalability)
12. [Observability](#12-observability)
13. [Integration with other modules](#13-integration-with-other-modules)
14. [Testing](#14-testing)
15. [Design decisions and rationale](#15-design-decisions-and-rationale)
16. [Extending the module](#16-extending-the-module)
17. [Troubleshooting](#17-troubleshooting)
18. [Known limitations and open decisions](#18-known-limitations-and-open-decisions)
19. [Glossary](#19-glossary)

---

## 1. What it does and what it does not

### Responsibilities

| # | Responsibility | Where |
|---|---|---|
| 1 | A typed **error taxonomy** (`AppError` and 12 concrete classes) carrying `code`, `httpStatus`, `category`, `retryable`, `details`, `cause` | `domain/app-error.ts` |
| 2 | One **mapper** that turns *anything thrown* into `{ status, body, category }` | `mapping/error-mapper.service.ts` |
| 3 | The **wire contract** `ErrorResponseBody` (`code`, `message`, `details?`, `traceId?`) | `domain/error-response.port.ts` |
| 4 | **Global HTTP filter** and a **per-gateway WebSocket filter** | `nest/*.filter.ts` |
| 5 | A shared **reporter**: rate-limited logging, exact metrics, failed-span marking, mapper-failure signalling | `nest/error-reporter.ts` |
| 6 | **In-process error metrics** with bounded cardinality | `metrics/errors.metrics.ts` |
| 7 | **Leak prevention**: fixed 5xx text, details projection and size caps, environment-gated internals | mapper |

### Non-responsibilities (owned elsewhere, deliberately)

| Concern | Owner |
|---|---|
| Redaction and serialization of log payloads | Logger |
| Request validation, Zod DTOs, the validation pipe | Validation |
| Pagination / filter / sort parsing | API Infrastructure |
| Body-parser rejections, request timeout, drain | HTTP (it writes some responses itself; see §13) |
| `Retry-After`, load shedding, rate limiting | Resilience |
| `WWW-Authenticate`, auth guards | Security |
| OpenTelemetry (spans, exporters, propagation) | Tracing |
| Exporting metrics to a backend | a Metrics module (polls this module's snapshot) |
| Retry policy of workers and queues | the worker's own code (this module only exposes `retryable`) |

---

## 2. Quick start

**Wire it once** (in `AppModule`; there is no `forRoot()` and no options):

```ts
@Module({ imports: [ConfigModule.forRoot(/* … */), LoggerModule /* … */, ErrorsModule] })
export class AppModule {}
```

**Throw typed errors** from domain code:

```ts
import { NotFoundError, UnprocessableEntityError } from '<infrastructure>/errors';

export class PostNotFoundError extends NotFoundError {
  override readonly code = 'POST_NOT_FOUND';
  constructor(postId: string, options?: { cause?: unknown }) {
    super(`Post ${postId} not found`, { postId }, options);
  }
}

if (!post) throw new PostNotFoundError(id);
if (balance < price) throw new UnprocessableEntityError('Insufficient funds', { balance, required: price });
```

**The client receives** (HTTP 404):

```ts
{ code: 'POST_NOT_FOUND', message: 'Post p-42 not found', details: { postId: 'p-42' }, traceId: '4bf9…' }
```

**For WebSocket gateways**, add `@UseFilters(WsExceptionFilter)` to the gateway class.

---

## 3. Architecture

### 3.1 Position and dependency rule

Architecture v3 defines six layers; a module may depend only on lower layers, and Layer 1 siblings must not import each
other. Errors' **production** imports are exactly:

| Imports | Why | Allowed |
|---|---|---|
| `../../config` | `CONFIG_SERVICE` → `getEnvironment()` | Layer 0 |
| `../../logger` | `LOGGER_SERVICE`, `ILogger` | Layer 0 |
| `../../tracing` | `getTraceContext`, `deriveContext`, `recordSpanError` | Layer 0 |
| `@nestjs/common`, `@nestjs/core`, `zod` | framework, `APP_FILTER`, Zod recognition | npm |
| `node:perf_hooks` | monotonic clock for the log limiter (injectable) | Node built-in |

Nothing from HTTP, Validation, Security, API Infrastructure or any Layer 2+ module. Conversely, **no module above or beside
it imports Errors' internals**; they import `errors/index.ts` only. Validation and API Infrastructure import **nothing**
from Errors at all (see §3.4).

### 3.2 Runtime flow

```
 throw new XxxError(...)                  anything thrown: AppError · HttpException · ZodError · TypeError · string · …
            │
            ▼
 Nest pipeline ──► GlobalExceptionFilter  (@Catch(), registered through APP_FILTER)
                      │
                      │ 1. ErrorMapperService.mapToErrorResponse(e)        → MappedError { status, body, category, mapperFailure? }
                      │       never throws; four cases in a fixed order (§6.1)
                      │
                      │ 2. ErrorReporter.report(e, mapped, 'http')
                      │       a. LOG    per-key rate limit → logCaughtException (level by outcome)
                      │       b. COUNT  metrics.record(category, status, code)           (never rate-limited)
                      │       c. SPAN   recordSpanError(e)  — only 5xx / Unknown
                      │       d. MAPPER FAILURE  log (rate-limited) + metrics.recordMapperFailure()
                      │
                      │ 3. host is not 'http'?  → rethrow the original exception (rpc, graphql)
                      │    headers already sent? → destroy the connection, write nothing
                      │    otherwise → Cache-Control: no-store, res.status(status).json(body)
                      ▼
                 serialization failed? → resend { code, message, traceId } without `details`; still failing → destroy
```

WebSocket: same mapper and reporter (`channel = 'ws'`), then `client.emit('error', body)`; never rethrows.

### 3.3 The four mapping cases

| # | Input | Result |
|---|---|---|
| 1 | `instanceof AppError` | its own `code`, `httpStatus`, `category`; message/details per the exposure policy (§6.3) |
| 2 | Nest `HttpException` (2b: http-errors-style 4xx raised outside Nest) | status from the exception; `code`/`category` from the fallback table (§6.5) |
| 3 | a **request-origin** `ZodError` | 400 `VALIDATION_ERROR`, `details` = capped `FieldError[]` |
| 4 | anything else (**Unknown**) | 500 `INTERNAL_ERROR`, fixed message, category `unknown` |

**Unknown is never a class.** Nothing can throw it on purpose, so `errorsByCategory.unknown` is a clean signal of a real
defect (and an unflagged ZodError, or an `AppError` with an impossible `httpStatus`, deliberately lands there).

### 3.4 The request-origin flag (the only coupling to its siblings)

A `ZodError` can mean two very different things: the *client* sent bad input, or *application code* failed to parse
something internal (an upstream response, a DB row, a job payload). Only the producer knows which.

- **Producers** — Validation's `ZodValidationPipe` and API Infrastructure's `@CursorParams()` / `@OffsetParams()` — set a
  **non-enumerable** `requestValidation = true` property on the very `ZodError` instance they throw (Validation's pipe uses
  `safeParse` and throws `result.error` itself, which is exactly what `parse()` throws).
- **Consumer** — the mapper's case 3 maps a ZodError to 400 **only** if that property is `=== true`.
- **No import, no shared symbol**: the contract is a plain string property, so no layering rule is broken.
- An unflagged ZodError (including from `validate()`, which serves Queue/Event boundaries) is Unknown → 500, logged at
  ERROR with its issues, counted as `unknown`.
- Each side pins itself in its own spec; `integration/validation-pipe.integration.spec.ts` pins that the real pipe and the
  real filter agree.

### 3.5 Class hierarchy

```
Error
 └─ AppError (abstract)                code · httpStatus · category · retryable · details · cause · name
     ├─ DomainError (abstract)         category = 'domain'
     │    ├─ NotFoundError 404 · ConflictError 409 · GoneError 410 · PreconditionFailedError 412
     ├─ ValidationError 400            category = 'validation'   (details: FieldError[] required)
     ├─ UnprocessableEntityError 422   category = 'validation'
     └─ InfrastructureError (abstract) category = 'infrastructure'
          ├─ UnauthorizedError 401 · ForbiddenError 403
          └─ RateLimitedError 429 · BadGatewayError 502 · ServiceUnavailableError 503 · TimeoutError 504   (retryable)
```

---

## 4. Folder structure and file reference

```
errors/
├── index.ts                         the ONLY public entry point
├── errors.module.ts                 @Global() module; APP_FILTER + mapper + metrics providers
├── errors.tokens.ts                 ERROR_MAPPER, ERRORS_METRICS_COLLECTOR (plain Symbol()s)
├── domain/
│   ├── app-error.ts                 AppError, DomainError, InfrastructureError and all concrete classes
│   └── error-response.port.ts       ErrorResponseBody (the wire contract)
├── mapping/
│   ├── error-mapper.port.ts         ErrorMapper, MappedError
│   ├── error-mapper.service.ts      the four-case mapper + caps + exposure policy
│   └── http-exception-status.map.ts status → { code, category, retryable } fallback table
├── metrics/
│   └── errors.metrics.ts            ErrorsMetricsCollector port, snapshot, in-process implementation
├── nest/
│   ├── index.ts                     exports the two filters
│   ├── global-exception.filter.ts   HTTP filter (send / abort / non-http rethrow)
│   ├── ws-exception.filter.ts       WebSocket filter (emit 'error')
│   ├── error-reporter.ts            log + count + span + mapper-failure, shared by both filters
│   ├── log-throttle.ts              per-key fixed-window log limiter
│   └── exception-logging.ts         log level / message policy
└── *.spec.ts, integration/*         tests (see §14)
```

| File | Responsibility | Key facts |
|---|---|---|
| `index.ts` | Public surface | Exports classes, types, tokens, module, filters. Never exports the mapper/metrics implementations, `ErrorReporter`, `LogThrottle`, the status map or `AppErrorOptions`. |
| `errors.module.ts` | DI wiring | `@Global()`. Provides `APP_FILTER → GlobalExceptionFilter`, `ERROR_MAPPER → ErrorMapperService`, `ERRORS_METRICS_COLLECTOR → ErrorsMetricsCollectorService`. Exports the two tokens. No imports, no `forRoot`. |
| `errors.tokens.ts` | Tokens | Plain `Symbol()` (never `Symbol.for`); the only file allowed to declare `ERROR_*` / `ERRORS_*` tokens. The metrics token is exported so a Metrics module can poll it (SPEC-ERRATA E-E1). |
| `domain/app-error.ts` | Taxonomy | Abstract base with `exposeDetails`, `exposeMessage`, `toClientDetails()`; sets `name` to the subclass name (non-enumerable); `cause` via `options`. |
| `domain/error-response.port.ts` | Wire type | Four fields only; `details` optional for every code. |
| `mapping/error-mapper.service.ts` | Mapping | Pure function of the thrown value and `getEnvironment()`; never throws (on failure returns a generic 500 with `mapperFailure`). |
| `mapping/http-exception-status.map.ts` | Fallback table | 19 explicit status rows + "other 4xx" / "other 5xx" defaults (§6.5). |
| `metrics/errors.metrics.ts` | Counters | `Map`-based, bounded; snapshots are fresh copies. |
| `nest/error-reporter.ts` | Reporting | One implementation for both filters; never throws. |
| `nest/log-throttle.ts` | Rate limit | Fixed window, bounded key count, injectable clock. |
| `nest/exception-logging.ts` | Log policy | Chooses ERROR / WARN / INFO and the message; never throws. |
| `nest/global-exception.filter.ts` | HTTP | Express-API duck typing (§8). |
| `nest/ws-exception.filter.ts` | WS | Emits the identical body on the `'error'` event. |

---

## 5. Public API reference

### 5.1 `AppError` (abstract)

```ts
abstract class AppError extends Error {
  abstract readonly category: 'domain' | 'validation' | 'infrastructure';
  abstract readonly code: string;
  abstract readonly httpStatus: number;
  readonly retryable: boolean = false;
  readonly details?: unknown;
  readonly cause?: unknown;                    // standard ES2022 error cause

  constructor(message: string, details?: unknown, options?: { cause?: unknown });

  get exposeDetails(): boolean;                // default: httpStatus < 500
  get exposeMessage(): boolean;                // default: httpStatus < 500
  toClientDetails(): unknown;                  // default: this.details
}
```

| Member | Purpose |
|---|---|
| `category` | Metrics/alerting bucket. Locked to a literal by each base class. |
| `code` | Stable client-facing identifier. A domain subclass overrides **only** this. |
| `httpStatus` | Locked to a literal by each concrete class; a bypass that yields a non-integer or a value outside 400–599 is answered as Unknown. |
| `retryable` | For internal consumers only (never on the wire). Typed `boolean`, so not compile-time locked. |
| `details` | Structured context. Always **logged** in full; sent to clients per `exposeDetails` / `toClientDetails()`. |
| `cause` | Root cause (a driver error). Logged, never sent. |
| `exposeDetails` | May `details` reach the client? `false` for 5xx unless overridden (and always in development/test). |
| `exposeMessage` | May `message` reach the client as written? `false` for 5xx unless overridden (and always in development/test). |
| `toClientDetails()` | The projection sent to the client; override to allow-list fields. |

`ValidationError` has constructor `(message, details: FieldError[], options?)` (details required). Every other class uses
`(message, details?, options?)`.

### 5.2 Concrete classes

| Class | Parent | Default `code` | HTTP | Category | Retryable |
|---|---|---|---|---|---|
| `NotFoundError` | `DomainError` | `NOT_FOUND` | 404 | domain | no |
| `ConflictError` | `DomainError` | `CONFLICT` | 409 | domain | no |
| `GoneError` | `DomainError` | `GONE` | 410 | domain | no |
| `PreconditionFailedError` | `DomainError` | `PRECONDITION_FAILED` | 412 | domain | no |
| `ValidationError` | `AppError` | `VALIDATION_ERROR` | 400 | validation | no |
| `UnprocessableEntityError` | `AppError` | `UNPROCESSABLE_ENTITY` | 422 | validation | no |
| `UnauthorizedError` | `InfrastructureError` | `UNAUTHORIZED` | 401 | infrastructure | no |
| `ForbiddenError` | `InfrastructureError` | `FORBIDDEN` | 403 | infrastructure | no |
| `RateLimitedError` | `InfrastructureError` | `RATE_LIMITED` | 429 | infrastructure | yes |
| `BadGatewayError` | `InfrastructureError` | `BAD_GATEWAY` | 502 | infrastructure | yes |
| `ServiceUnavailableError` | `InfrastructureError` | `SERVICE_UNAVAILABLE` | 503 | infrastructure | yes |
| `TimeoutError` | `InfrastructureError` | `TIMEOUT` | 504 | infrastructure | yes |

Notes: 401/403 are *infrastructure* (not domain) by design. 503 = call not attempted (dependency down, breaker open); 504 =
attempted and too slow; 502 = upstream answered with something invalid. The class codes and the fallback-table codes agree
for 410, 412, 422 and 502, so a thrown class and a bare `HttpException` of the same status report identically.

### 5.3 Types

```ts
type ErrorCategory = 'domain' | 'validation' | 'infrastructure';
interface FieldError { path: string; message: string }          // path is dotted: 'tags.0', '' = root
interface ErrorResponseBody { code: string; message: string; details?: unknown; traceId?: string }

interface MappedError {
  status: number;
  body: ErrorResponseBody;
  category: ErrorCategory | 'unknown';
  mapperFailure?: unknown;     // internal: set only when the mapper failed or an AppError had an impossible httpStatus
}
interface ErrorMapper { mapToErrorResponse(exception: unknown): MappedError }

interface ErrorsMetricsCollector {
  record(category: ErrorCategory | 'unknown', status: number, code: string): void;
  recordMapperFailure?(): void;                  // optional: fakes written against the original port keep compiling
  recordLogSuppressed?(count?: number): void;    // optional, same reason
  getMetricsSnapshot(): ErrorsMetricsSnapshot;
}
```

### 5.4 Tokens, module, filters

| Export | Notes |
|---|---|
| `ERROR_MAPPER` | Inject an `ErrorMapper` anywhere (the module is global). |
| `ERRORS_METRICS_COLLECTOR` | Inject an `ErrorsMetricsCollector`; a Metrics module polls `getMetricsSnapshot()`. |
| `ErrorsModule` | Import once, in `AppModule`. |
| `GlobalExceptionFilter` | Wired automatically via `APP_FILTER`. |
| `WsExceptionFilter` | `@UseFilters(WsExceptionFilter)` per gateway (a global registration does not reliably reach gateways). |

---

## 6. Behaviour reference

### 6.1 Mapping decision table

| Input | Status / code / category | `message` | `details` |
|---|---|---|---|
| `AppError` 4xx | its own | its own (≤ 1000 chars) | `toClientDetails()` (capped) — all environments |
| `AppError` 5xx | its own | fixed text by status; its own only if `exposeMessage` or development/test | withheld unless `exposeDetails` or development/test |
| `AppError`, `httpStatus` not an integer in 400–599 | 500 `INTERNAL_ERROR` / `unknown` (+ `mapperFailure`) | `Internal server error` | none |
| `HttpException` 4xx | fallback table | original (array messages joined with `; `) | never |
| `HttpException` 5xx | fallback table | development/test: original; otherwise fixed text by status | never |
| http-errors-style (`status`/`statusCode` 4xx **and** `expose === true`) | fallback table | original | never |
| request-origin `ZodError` | 400 `VALIDATION_ERROR` / validation | `Validation failed` | `FieldError[]` |
| unflagged `ZodError`, or any other value | 500 `INTERNAL_ERROR` / unknown | `Internal server error` (always) | development/test: `{ name, message }` (+ `stack` in development only) |
| mapper itself failed | 500 `INTERNAL_ERROR` / unknown (+ `mapperFailure`) | `Internal server error` | none |

`traceId` is added to every body when `getTraceContext() ?? deriveContext()` yields one (only when a span is active); it is
otherwise omitted, never serialized as `'undefined'`.

### 6.2 Environment rule

`CONFIG_SERVICE.getEnvironment()` (Config validates it to exactly `development | staging | production | test`):

| Environment | Internals (real 5xx messages, `details` on 5xx, Unknown `{name, message}`) | Stack traces |
|---|---|---|
| `development` | exposed | yes |
| `test` | exposed | no |
| `staging`, `production`, anything else | hidden (fail-safe default) | no |

### 6.3 Message and details exposure

- **Message**: 4xx → as authored. 5xx → fixed by status (`501 Not implemented`, `502 Bad gateway`, `503 Service unavailable`,
  `504 Gateway timeout`, otherwise `Internal server error`) unless `exposeMessage` is overridden to `true`. A 4xx class that
  returns `exposeMessage = false` gets `Request could not be processed`. The real message is always logged.
- **Details**: `exposeDetails` gates *whether*; `toClientDetails()` decides *what*; the mapper then caps entries and bytes.

### 6.4 Size caps (anti-amplification)

| Constant | Value | Applies to |
|---|---|---|
| `MAX_CLIENT_MESSAGE_CHARS` | 1000 | any client-bound `message` (clipped with `…`) |
| `MAX_FIELD_ERRORS` | 50 | entries in a client-bound `details` array; the rest collapse into one `{ path: '', message: 'N more errors omitted' }` (added only to FieldError-shaped arrays) |
| `MAX_DETAILS_BYTES` | 8 KB | serialized `details`: an oversized object → `{ truncated: true }`; an oversized array keeps the leading entries that fit (+ marker) |
| `MAX_ISSUE_PATH_CHARS` / `MAX_ISSUE_MESSAGE_CHARS` | 200 / 200 | each Zod issue path and message |
| Zod issues examined | first 50 | `flattenZodIssues` slices **before** mapping (a body with 5000 invalid items costs 50 mappings) |
| `MAX_DISTINCT_CODES` | 500 | `errorsByCode` keys; the rest fold into `_OTHER` and are counted in `codesOverflowed` |
| Log-limiter keys | 256 | oldest evicted |

A `details` value that cannot be serialized (circular, BigInt) does not break the mapper; the filter drops it at send time.

### 6.5 Fallback table (`HttpException` and http-errors statuses)

| Status | Code | Category | Retryable |
|---|---|---|---|
| 400 | `VALIDATION_ERROR` | validation | no |
| 401 / 403 | `UNAUTHORIZED` / `FORBIDDEN` | infrastructure | no |
| 404 | `NOT_FOUND` | domain | no |
| 405 / 406 | `METHOD_NOT_ALLOWED` / `NOT_ACCEPTABLE` | validation | no |
| 408 | `REQUEST_TIMEOUT` | infrastructure | yes |
| 409 / 410 / 412 | `CONFLICT` / `GONE` / `PRECONDITION_FAILED` | domain | no |
| 413 / 415 / 422 | `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` / `UNPROCESSABLE_ENTITY` | validation | no |
| 429 | `RATE_LIMITED` | infrastructure | yes |
| 500 / 501 / 502 | `INTERNAL_ERROR` / `NOT_IMPLEMENTED` / `BAD_GATEWAY` | infrastructure | 502: yes |
| 503 / 504 | `SERVICE_UNAVAILABLE` / `TIMEOUT` | infrastructure | yes |
| other 4xx | `CLIENT_ERROR` | validation | no |
| other 5xx | `INTERNAL_ERROR` | infrastructure | no |

A client mistake is never reported as `INTERNAL_ERROR`, so alerts keyed on that code do not fire on user error. A status
outside 400–599 normalizes to 500.

### 6.6 Zod handling

- Recognized by contract (`name === 'ZodError'` and an `issues` array) or `instanceof ZodError`, so errors from another zod
  copy or `zod/v4` still work.
- A symbol in an issue path (zod v4 `PropertyKey[]`) cannot make path joining throw (`String(p)` is applied per key).
- Paths are dotted (`items.3.name`); an empty string is a root-level issue.
- 400 only if flagged request-origin (§3.4).

---

## 7. The reporting pipeline

`ErrorReporter.report(exception, mapped, channel)` runs four steps in this order and **never throws**:

1. **Log** — `LogThrottle.check(key, limit)`; if allowed, `logCaughtException(...)`; if not, `recordLogSuppressed()`.
2. **Count** — `metrics.record(category, status, code)`, always, exactly.
3. **Span** — for `category === 'unknown'` or `status >= 500`: Tracing's `recordSpanError(exception)` (injectable for tests).
4. **Mapper failure** — if `mapped.mapperFailure` is set: `recordMapperFailure()` and one rate-limited ERROR line whose cause
   is the mapper's own error.

### 7.1 Log level and message policy (`exception-logging.ts`)

| Outcome | Level | Message | Stack/cause |
|---|---|---|---|
| category `unknown` | ERROR | `Unhandled exception` (`Unhandled WS exception`) | yes |
| any 5xx | ERROR | `Request failed` | yes |
| 401 / 403 / 429 | WARN | `Request rejected` | no |
| any other 4xx | INFO | `Request rejected` | no |

Meta: `{ code, status }`, plus `errorName` for WARN/INFO, plus `suppressedSincePrevious` when lines were withheld. The WS
channel prefixes messages with `WS `. Redaction of the logged payload (including `details` and `cause`) is Logger's job.

### 7.2 Log rate limit (`log-throttle.ts`)

- **Key:** `channel | category | status | code | error class name` (built from outcome, never from request data).
- **Limits per 10-second window per key:** 50 ERROR (unknown and 5xx), 20 WARN (401/403/429), 20 INFO (other 4xx); 5 for
  the mapper-failure line.
- **Algorithm:** fixed window. First call in a window → allowed, and reports the number withheld in the previous window as
  `suppressedSincePrevious`. Further calls are allowed up to the limit, then counted as suppressed.
- **Bounded:** at most 256 keys; the oldest is evicted (its pending suppressed count is lost, an accepted trade-off).
- **Clock:** a constructor argument (`performance.now` by default) so tests are deterministic.
- **Scope:** one limiter per filter instance, so HTTP and WS have separate budgets. Metrics are never limited.

### 7.3 Metrics (`errors.metrics.ts`)

```ts
interface ErrorsMetricsSnapshot {
  errorsTotal: number;
  errorsByCategory: { domain: number; validation: number; infrastructure: number; unknown: number };
  errorsByCode: Record<string, number>;     // ≤ 500 distinct codes, then '_OTHER'
  errorsByStatus: Record<number, number>;
  mapperFailures: number;
  logsSuppressed: number;
  codesOverflowed: number;
}
```

In-process counters; every snapshot is a fresh copy. There is intentionally **no `getHealth()`** (nothing to check). With N
instances, scrape per instance and aggregate in the metrics backend.

---

## 8. The HTTP and WebSocket filters

### 8.1 `GlobalExceptionFilter`

- Registered through `APP_FILTER` (`@Catch()` catches everything).
- **Non-HTTP hosts** (`rpc`, `graphql`): reports (log + count + span), then **rethrows the original exception**.
- **Headers already sent** (streaming): writes nothing; destroys the connection (`res.destroy()`, else `res.end()`).
- **Normal path:** `Cache-Control: no-store`, `res.status(status).json(body)`.
- **Serialization failure:** `json()` stringifies before writing, so nothing was sent; it retries with
  `{ code, message, traceId? }` (no `details`); if that fails too, it aborts the connection.
- **Platform:** the filter uses the Express response API (`status().json()`, `headersSent`, `setHeader`, `destroy`). Express
  is the declared platform (`http/bootstrap/platform.adapter.ts`). A project that moves to Fastify must replace this
  send/abort pair together with that file, or responses will not be sent.

### 8.2 `WsExceptionFilter`

Same mapper, same reporter (`channel = 'ws'`), then `client.emit('error', body)` with the identical `ErrorResponseBody`.
A missing or disconnected client never turns reporting into a second error. It is applied per gateway because a global
registration does not reliably reach gateways. The final event name and payload belong to the future Realtime module.
A gateway's `@MessageBody()` is not reliably covered by the global validation pipe; validate explicitly there.

### 8.3 Failures that never reach the filter

Some HTTP failures are produced before a controller (body-parser rejections, the request timeout, drain) or outside Nest's
pipeline (a raw `app.use()` middleware). Body-parser errors reach the filter and are mapped; the timeout middleware writes
its own 503 directly, with a wire shape that `integration/http-errors.integration.spec.ts` compares live against Errors'
output for a `ServiceUnavailableError`. Workers, cron jobs and event listeners are outside Nest's pipeline entirely (§13).

---

## 9. Configuration and environment

The module has **no configuration of its own**: no `forRoot`, no options, no Config namespace, no environment variables.
It reads exactly one value: `CONFIG_SERVICE.getEnvironment()`. It requires Config and Logger to be registered globally and
uses Tracing through plain functions (no DI). All limits are source constants (§6.4).

| Need | Provided by |
|---|---|
| Environment name | Config (validated to `development`, `staging`, `production`, `test`) |
| Logging | Logger (`LOGGER_SERVICE`) |
| Trace id, span marking | Tracing (`getTraceContext`, `deriveContext`, `recordSpanError`) |

---

## 10. Safety guarantees and security model

### 10.1 Guarantees

| Guarantee | Mechanism |
|---|---|
| The error pipeline never throws and never replaces the original error | mapper, reporter, logging helper and metrics are each wrapped; the filter's send/abort has nested fallbacks |
| Unclassifiable input is answered safely | case 4: fixed 500 body, real error logged |
| A broken mapper is visible | `mapperFailure` → ERROR log + `mapperFailures` counter |
| Output size is bounded | message, entries, serialized bytes, Zod issues (§6.4) |
| Memory is bounded | ≤ 500 code keys, ≤ 20 status keys in practice, ≤ 256 limiter keys |
| Internals are hidden by default | exposure only for `development` / `test`; any unknown value behaves like production |
| Error responses are not cached | `Cache-Control: no-store` |
| No second response after streaming began | destroy instead of write |

### 10.2 What can reach a client, and how it is controlled

| Data | Control |
|---|---|
| 4xx `message` | authored by the developer; clipped to 1000 chars |
| 5xx `message` | replaced by fixed text outside development/test; opt-in per class |
| `details` | 4xx only (5xx opt-in); projected by `toClientDetails()`; ≤ 50 entries and ≤ 8 KB |
| `cause`, stack, driver errors | never sent (stack only in `development`, Unknown errors only) |
| Zod text | issue paths and messages capped at 200 chars so attacker-supplied input is not reflected back at full length |
| `retryable`, `category`, `httpStatus` | never in the body |

### 10.3 Residual risks (and who owns them)

- A **4xx message or details authored carelessly** can still contain data the caller should not see. Mitigation: override
  `toClientDetails()`; code review.
- **Logged payloads** (`details`, `cause`) rely on Logger's redaction.
- **Environment mislabelling** exposes internals; Config validates the value to four names, so this requires a deliberately
  wrong deployment (see §18, F-11).

---

## 11. Performance and scalability

- **Per-error cost:** constant-time mapping (bounded work even for a 5000-issue Zod error), one rate-limited log call, a
  few counter increments. Measured on Node 22: constructing and throwing an `AppError` subclass costs ≈ **4.9 µs** at stack
  depth 5 and ≈ **6.5 µs** at depth 50 (dominated by stack capture). Mapper and JSON costs are small by construction but
  were not benchmarked in isolation.
- **Memory:** fixed upper bound (§10.1); nothing accumulates per request.
- **No locks, no I/O** inside the module; the only I/O is the Logger, which is what the rate limit protects.
- **Outage behaviour:** at 5,000 identical 503s the log receives at most 50 ERROR lines per 10-second window for that key
  (pinned by `hardening.spec.ts`), while all 5,000 are counted exactly.
- **Hot paths:** do not use exceptions for expected, frequent outcomes (a cache miss, an optional lookup); return `null` or a
  result type.
- **Multi-instance:** counters are per process; aggregate in the metrics backend.
- **Not measured:** end-to-end latency of the error path with the real Logger under load. Recommended before large-scale
  rollout (§14.5).

---

## 12. Observability

### 12.1 Signals

| Signal | Where | Meaning |
|---|---|---|
| ERROR `Unhandled exception` | logs | a defect: unknown error, unflagged ZodError, impossible `httpStatus` |
| ERROR `Request failed` | logs | a 5xx |
| WARN/INFO `Request rejected` | logs | a client error (401/403/429 at WARN) |
| ERROR `Error mapper failed — responded with a generic 500` | logs | the error pipeline itself failed |
| `suppressedSincePrevious: N` | logs | an outage is under way |
| `errorsByCategory.unknown` | metrics | real defects |
| `mapperFailures`, `codesOverflowed`, `logsSuppressed` | metrics | pipeline health, cap too low, rate limiting active |
| span status ERROR + `exception` event | traces | the failed operation, with type, message and stack |

### 12.2 Suggested alerts

- any increase in `errorsByCategory.unknown`;
- `mapperFailures > 0`;
- `codesOverflowed > 0`;
- a sustained spike in `logsSuppressed`;
- 5xx ratio above the SLO for several minutes.

### 12.3 Correlating a client report

The client's `traceId` (from the response body) matches the log lines and the trace span of the failing request. Because a
5xx message is replaced for the client, the **real** message is in the log line carrying the same `code` and `traceId`.

---

## 13. Integration with other modules

| Module | Relationship | Notes |
|---|---|---|
| **Config** | Errors reads `getEnvironment()` | Layer 0 |
| **Logger** | Errors logs through `LOGGER_SERVICE` | redaction/serialization are Logger's |
| **Tracing** | Errors reads the trace id and marks failed spans | `recordSpanError` is a DI-free function added to Tracing's public surface |
| **Validation** | pipe sets the request-origin flag; no import either way | `validate()` deliberately does not flag |
| **API Infrastructure** | pagination decorators set the flag; no import | its own spec pins its side |
| **HTTP** | body-parser errors flow into the filter; the timeout middleware writes its own 503 | `integration/http-errors.integration.spec.ts` pins agreement |
| **Security** | throws Nest exceptions (`UnauthorizedException`, `ServiceUnavailableException`); mapped through the fallback table | 5xx text is fixed outside development/test |
| **Resilience** | sets `Retry-After` itself before throwing | Errors adds no headers beyond `Cache-Control` |
| **Queue / Idempotency / workers** | recognize Zod errors by contract; use `AppError.retryable` | outside the filters (see §18) |
| **Metrics (future)** | polls `getMetricsSnapshot()` through the token | Errors never imports it |
| **Realtime (future)** | owns the final WS event name | Errors emits `'error'` today |

---

## 14. Testing

### 14.1 Spec catalogue

About 180 declared tests across 12 spec files (`it.each` expands to more at run time):

| Spec | Tests | Pins |
|---|---|---|
| `domain/app-error.spec.ts` | 9 | taxonomy values, `name`, `cause`, `@ts-expect-error` locks on `httpStatus`/`category`, retryable flags |
| `mapping/error-mapper.service.spec.ts` | 21 | the four cases, environment matrix, message shapes, traceId, Zod flattening |
| `review-regressions.spec.ts` | 35 | R-01…R-13: cause/name, 5xx leak matrix, size caps, never-throw guarantees, headers-sent, `no-store`, log levels, other-zod-copy, cardinality, real e2e |
| `hardening.spec.ts` | 61 | H-01…H-13: request-origin flag, 5xx message policy, details projection and byte caps, mapper-failure reporting, log throttle, shared reporter, metrics overflow, new classes, Zod work bound, `details` contract, impossible `httpStatus`, span marking |
| `errors.module.spec.ts` | 8 | real DI, `@Global` reachability, production vs development bodies, metrics through real requests |
| `metrics/errors.metrics.spec.ts` | 5 | zero state, increments, independent snapshots, cardinality |
| `nest/global-exception.filter.spec.ts`, `nest/ws-exception.filter.spec.ts` | 2 + 2 | order and shape through fake hosts |
| `boundary.spec.ts` | 9 | static rules over production sources (§14.3) |
| `integration/validation-pipe.integration.spec.ts` | 13 | real Validation pipe → real filter agree (the request-origin contract) |
| `integration/validation-review.integration.spec.ts` | 8 | Validation's review fixes proven through a real request |
| `integration/http-errors.integration.spec.ts` | 9 | body-parser 413/415/400, timeout 503 wire parity, webhook guard 503 text |

The integration specs live here (not in HTTP or Validation) because Layer 1 siblings may not import each other; Errors is the
place allowed to know both, reaching them only through their public `index.ts`.

### 14.2 Conventions

- **Mapper-level tests need no Nest:** `new ErrorMapperService({ getEnvironment: () => 'production' } as unknown as ConfigService)`.
- **End-to-end tests** use the real `ConfigModule` (static source), a Logger stub providing `LOGGER_SERVICE`, and
  `ErrorsModule`; use a fresh app per test; strip `traceId` before deep-equal comparisons.
- **A stubbed `CONFIG_SERVICE` must implement `getEnvironment()`**; otherwise every error becomes a generic 500 and
  `mapperFailures` rises.
- **A hand-made ZodError** thrown at the filter must carry `requestValidation = true` to be a 400.
- **Fake metrics** need only `record` and `getMetricsSnapshot`.
- **Deterministic limiter tests:** `new ErrorReporter(logger, metrics, { throttle: new LogThrottle(10_000, 256, clock.now) })`;
  observe span marking with `{ recordSpanError: jest.fn() }`.
- **Errors' own specs import no sibling module** (a review rule: `boundary.spec.ts` scans production files only). The
  `integration/` folder is the documented exception.
- **Each producer pins its own side** of the request-origin contract in its own spec.

### 14.3 Boundary rules (`boundary.spec.ts`)

Fails if production code: touches `process.env`; uses `Symbol.for()`; declares `ERROR_*` / `ERRORS_*` tokens outside
`errors.tokens.ts`; builds its own redaction or serialization; imports anything outside its folder except Config, Tracing,
Logger and npm/Node packages; depends on Metrics or Health; or exports internals from `index.ts`.

### 14.4 Running

```bash
npm test -- errors                      # this module (plus any path containing "errors")
npm test -- errors validation api-infrastructure tracing    # the modules that share the request-origin contract
npx jest src/infrastructure/errors --coverage --collectCoverageFrom='src/infrastructure/errors/**/*.ts'
```

### 14.5 Not yet covered (recommended)

Load and chaos tests (error storm with the real Logger sink, dependency outage and recovery), property-based fuzzing of the
mapper, a coverage threshold and mutation testing for `mapping/` and `nest/`, a Fastify run if the platform ever changes,
an application-wide error-code registry test (uniqueness and format), and golden-file wire-contract tests.

---

## 15. Design decisions and rationale

| Decision | Rationale |
|---|---|
| One mapper shared by HTTP and WS | the two channels can never drift apart |
| `Unknown` is not a class | a clean signal for real defects; nothing can throw it deliberately |
| Wire body is exactly four fields | a stable client contract; `retryable`/`category`/`httpStatus` stay internal; no `correlationId` (it already travels as a response header) |
| `details` optional for every code | `BadRequestException` has none; clients branch on `code`, never on its presence |
| Tokens are plain `Symbol()`; metrics token exported | no `Symbol.for` global registry; a Metrics module must be able to poll |
| No `forRoot`, no options, no Config namespace | the module needs one value (`getEnvironment()`); fewer moving parts, no pre-Config phase |
| Request-origin flag as a string property | marks provenance without any import between Layer 1 siblings |
| Pipe uses `safeParse` and throws `result.error` | needs no `try/catch` and throws the identical error `parse()` would |
| 5xx `AppError` message replaced by default | aligns `AppError` with the existing `HttpException` 5xx policy; a careless template literal cannot leak internals; the `code` is the contract |
| `exposeMessage` / `exposeDetails` / `toClientDetails()` | per-class, explicit, reviewable opt-ins instead of global flags |
| Impossible `httpStatus` → Unknown | the status is what clients and dashboards trust; nothing riding with it can be trusted |
| New port methods optional; snapshot fields additive | backward-compatible contracts: existing fakes and consumers keep working |
| Reporter shared, constructed inside each filter | one code path for log/count/span without changing the filters' constructor signatures |
| Separate log budgets for HTTP and WS | a noisy channel cannot starve the other |
| Metrics never rate-limited | counts must stay exact even when lines are withheld |
| Span marking only for 5xx / Unknown, not rate-limited | client errors are not failed operations; it adds an event to an existing span and costs no I/O |
| `recordSpanError` lives in Tracing | single ownership of OpenTelemetry |
| Filter writes through the Express API | Express is the declared platform; swapping is a documented, local change |
| Errors' specs import no siblings (except `integration/`) | keeps the layering rule intact even in tests |

### Review changes at a glance

| Finding | Change |
|---|---|
| F-01 | only a request-origin ZodError is a 400 |
| F-03 | per-key log rate limit with suppressed count |
| F-04 | fixed 5xx text for `AppError`; `exposeMessage` opt-in |
| F-05 | `toClientDetails()` and an 8 KB cap |
| F-06 | failing mapper is logged and counted |
| F-07 | code cap 100 → 500, `codesOverflowed` |
| F-10 | `GoneError`, `PreconditionFailedError`, `UnprocessableEntityError`, `BadGatewayError`; 412 row |
| F-12, F-14, F-15 | bounded Zod work; marker only on FieldError arrays; shared `ErrorReporter` |
| F-13 | impossible `httpStatus` answered as Unknown |
| F-16 | `details` contract documented and pinned |
| F-17 | failed spans marked through Tracing |
| F-02, F-08, F-09 | no change needed (Express is declared; Resilience sets `Retry-After`; trace id comes from the active span) |
| F-11 | deliberately not changed (§18) |

---

## 16. Extending the module

### Add a class for a new status

1. Add the class in `domain/app-error.ts` (extend `DomainError`, `InfrastructureError`, or `AppError`; literal `httpStatus`, default `code`).
2. Add (or confirm) the row in `mapping/http-exception-status.map.ts` with the **same** code and category.
3. Export it from `index.ts`.
4. Add tests: taxonomy (`app-error.spec.ts`), mapping and parity with the fallback row (as in `hardening.spec.ts` H-09).

### Add a field or metric

Extend `ErrorsMetricsSnapshot` additively; make any new collector method optional on the port; update
`errors.metrics.spec.ts`.

### Add a limit

Add a named constant next to the existing ones, apply it in the mapper, and add a bound test (an input just over the limit).

### Support another HTTP platform

Replace `GlobalExceptionFilter.send()` / `abort()` (or use `HttpAdapterHost`) in the same change as the platform adapter, and
add an end-to-end test on that platform.

### Add a request-origin producer

Set the same non-enumerable `requestValidation = true` on the ZodError you throw while parsing request input, and pin it in
your module's own spec. Do not import Errors.

---

## 17. Troubleshooting

| Symptom | Likely cause | Look at |
|---|---|---|
| A bad request returned a generic 500 | a ZodError raised outside the pipe (flag missing): `schema.parse()` in a controller or `validate()` | ERROR `Unhandled exception` with the issues; use a `createZodDto()` DTO |
| Client sees `Service unavailable` with no hint | by design for 5xx | the log line with the same `code` and `traceId` |
| All errors are suddenly generic 500s | the mapper is failing (e.g. a config stub without `getEnvironment()`) | ERROR `Error mapper failed`, `mapperFailures` |
| A custom 5xx message never reaches the client | the 5xx message policy | override `exposeMessage` if it is truly end-user text |
| `details` missing on a 5xx | the 5xx details policy | override `exposeDetails` or use a 4xx class |
| `details` missing on a 400 | the 400 came from `BadRequestException` | `details` is optional for every code |
| Fewer log lines than errors during an incident | the rate limit | `suppressedSincePrevious`, `logsSuppressed` |
| `_OTHER` appears in `errorsByCode` | a code built from data, or > 500 real codes | `codesOverflowed` |
| A trace shows ERROR without a stack | the failure bypassed the filters (worker, cron, raw middleware) | §13 and §8.3 |
| Error responses never arrive after switching platform | the filter writes through the Express API | §8.1 |

---

## 18. Known limitations and open decisions

- **Express only** (§8.1).
- **Explicit internals flag (review F-11) not implemented.** Exposure depends on the validated environment name. A dedicated
  `errors.exposeInternals` flag would need a Config namespace registered by Errors and would change Errors' DI shape; decide
  before adding it.
- **`retryable` is not compile-time locked** (typed `boolean`); treat it as convention.
- **Workers, cron jobs and event listeners are outside the filters**: nothing is mapped, logged or counted for them. A shared
  `classifyError` / `isRetryable` helper and an `AppError` serialization format for crossing process boundaries are
  candidate additions.
- **Three log limiters exist** in the project (Errors, HTTP, and the ones in Cache and Database). Errors (Layer 1) cannot import
  the Layer 2 ones; consolidating needs a decision on where a Layer-1-importable helper lives.
- **The Zod-error recognition is encoded twice**: Validation exposes `isZodErrorLike` for modules above it; Errors keeps a
  private copy because it may not import a sibling. Do not unify them by importing.
- **No `Retry-After` / `WWW-Authenticate` from Errors**: Resilience sets the former itself; the latter depends on the auth scheme
  (Security's decision).
- **No RFC 9457 (`application/problem+json`) or message localization**: would change the four-field contract; needs a
  versioned decision.
- **Load, chaos, fuzz and mutation testing are not in place** (§14.5).

---

## 19. Glossary

| Term | Meaning |
|---|---|
| **AppError** | the abstract base of every deliberately thrown application error |
| **Category** | `domain`, `validation` or `infrastructure` (plus `unknown`, produced only by the mapper) |
| **Code** | the stable, UPPER_SNAKE_CASE client-facing identifier; part of the public API |
| **Unknown** | anything thrown that is not an `AppError`, a `HttpException`, an http-errors-style 4xx, or a request-origin ZodError |
| **Request-origin** | a ZodError raised while validating the incoming request; marked with `requestValidation = true` |
| **Fixed text** | the generic message a client receives for a 5xx (`Service unavailable`, …) |
| **Mapper failure** | the mapper threw, or an `AppError` declared an impossible `httpStatus`; answered as a generic 500 and reported |
| **Reporter** | `ErrorReporter`: log + count + span + mapper-failure, shared by both filters |
| **Suppressed** | a log line withheld by the rate limit; counted and reported on the next allowed line |
| **Fallback table** | status → code/category used for `HttpException` and http-errors-style errors |
| **Layer 0 / Layer 1** | Config, Tracing, Logger / HTTP, Validation, Security, API Infrastructure, Errors |

---

*Related documents: `ERRORS_MODULE_GUIDE.md` (usage from a domain), `validation/VALIDATION_MODULE_GUIDE.md` (the producer side
of the request-origin flag, decision E-V23), `architecture-v3.md` (layers and principles).*
