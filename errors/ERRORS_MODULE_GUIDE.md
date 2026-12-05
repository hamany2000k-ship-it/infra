# Errors Module — Developer Guide (final)

Everything a domain or feature module needs in order to throw, shape, log and count errors correctly, so you never have to open the module's source. It describes the module as it stands after the architecture, security and production-readiness review: finding ids such as F-04 refer to that review, and section 20 lists them. The `code` values are the stable contract with clients.

## 1. The rules (read this first)

1. **Import only from `errors/index.ts`.** Nothing deeper is public.
2. **Throw an `AppError` subclass** from domain and service code. Never throw `HttpException`, a string or a bare `Error` on purpose: only an `AppError` carries a precise code, status, category and retry flag.
3. **New domain code = a subclass that overrides only `code`.** `httpStatus` and `category` are locked by the type system.
4. **`message` reaches the client for 4xx. For a 5xx `AppError` it is replaced by fixed text outside development/test** (the real message is still logged). A class whose 5xx message is written for end users opts in with `exposeMessage`.
5. **`details` reaches the client for 4xx only** (and for 5xx in development/test). Project it with `toClientDetails()`. Whatever is sent is capped at 50 entries and 8 KB serialized.
6. **Wrap lower-level failures with `{ cause }`** (third constructor argument) so logs and traces see the root cause. The cause never reaches the client.
7. **Never log and rethrow.** The filter reports every caught exception exactly once: log, metrics and trace span.
8. **Never hand-parse the request in a controller.** Declare a `createZodDto()` DTO. A `Schema.parse(req.body)` throws a ZodError that is not request-origin, so it becomes a 500, not a 400.
9. **Do not import `ErrorsModule` in a feature module and do not register your own global HTTP filter.** `AppModule` imports it once; it is `@Global()`.
10. **WebSocket gateways** add `@UseFilters(WsExceptionFilter)` themselves.
11. **Codes are static constants:** UPPER_SNAKE_CASE, unique across the application, prefixed with the domain, never built from data.
12. **Respect the layering.** Errors is a Layer 1 module: it may depend only on Config, Tracing and Logger (section 2).

## 2. How it works and where it sits

```
your code throws
      │
      ▼
GlobalExceptionFilter  (APP_FILTER, @Catch())
  1. ErrorMapper.mapToErrorResponse(e)  → { status, body, category }
  2. ErrorReporter.report(...)          → log (rate-limited) · count (exact) · mark the failed span (5xx / Unknown)
                                          · report a mapper failure
  3. send: res.status(status).json(body), Cache-Control: no-store
```

Folders: `domain/` (the classes and the wire type), `mapping/` (the one mapper both filters share), `metrics/` (in-process counters), `nest/` (HTTP filter, WS filter, `ErrorReporter`, log limiter, log-level policy).

The mapper decides in four cases, in order: (1) `AppError`; (2) Nest `HttpException`, plus http-errors-style client errors raised outside Nest; (3) a **request-origin** `ZodError`; (4) **Unknown**. Unknown is never a class: you cannot throw one on purpose, so `errorsByCategory.unknown` is a trustworthy signal of a real defect.

**Dependencies:** Config (`CONFIG_SERVICE`, it calls `getEnvironment()`), Logger (`LOGGER_SERVICE`) and Tracing (the plain functions `getTraceContext`, `deriveContext`, `recordSpanError`). Nothing else, and nothing from a later module.

**Layering (architecture v3).** Errors imports only those three Layer 0 modules (plus Node built-ins). Validation and API Infrastructure import nothing from Errors. Their only coupling is a plain string property, not an import: Validation's pipe and API Infrastructure's `@CursorParams()` / `@OffsetParams()` set a non-enumerable `requestValidation = true` on the ZodError they throw, because that input IS the request. Errors maps only flagged ZodErrors to 400. A ZodError without the flag came from application code (a job payload, an upstream response, `validate()`), which is a server defect: 500, logged at ERROR, counted as `unknown`. Errors' own specs import no sibling module; each producer pins its side in its own spec, and `integration/validation-pipe.integration.spec.ts` pins that the real pipe and the real filter agree.

## 3. Public API (`index.ts`)

| Export | Kind | Purpose |
|---|---|---|
| `AppError`, `DomainError`, `InfrastructureError` | abstract classes | Base types. Use them in `instanceof` checks, or extend them (section 7.6). |
| `NotFoundError`, `ConflictError`, `GoneError`, `PreconditionFailedError` | classes | Domain errors: 404, 409, 410, 412. |
| `ValidationError`, `UnprocessableEntityError` | classes | 400 with field errors; 422 for a business rule. |
| `UnauthorizedError`, `ForbiddenError`, `RateLimitedError`, `ServiceUnavailableError`, `TimeoutError`, `BadGatewayError` | classes | Infrastructure errors: 401, 403, 429, 503, 504, 502. |
| `ErrorCategory`, `FieldError` | types | `'domain' / 'validation' / 'infrastructure'`; `{ path, message }`. |
| `ErrorResponseBody` | type | The wire body. |
| `ErrorMapper`, `MappedError` | types | Mapper port and its result. |
| `ErrorsMetricsCollector`, `ErrorsMetricsSnapshot` | types | Metrics port and snapshot. |
| `ERROR_MAPPER`, `ERRORS_METRICS_COLLECTOR` | DI tokens | Plain `Symbol()`s. The second is exported so a Metrics module can poll it. |
| `ErrorsModule` | module | Imported once, by `AppModule`. |
| `GlobalExceptionFilter`, `WsExceptionFilter` | filters | The first is wired automatically; the second is applied per gateway. |

Not exported on purpose: `ErrorMapperService`, the metrics service, `ErrorReporter`, the log limiter, the status fallback table, and `AppErrorOptions` (type a constructor's options inline as `{ cause?: unknown }`).

## 4. The wire contract

```ts
interface ErrorResponseBody {
  code: string;        // stable, machine-readable, UPPER_SNAKE_CASE
  message: string;     // human-readable, safe to show
  details?: unknown;   // optional for EVERY code
  traceId?: string;    // omitted when no span is active (never the string 'undefined')
}
```

Exactly these four fields. `httpStatus`, `category` and `retryable` are **not** in the body, and there is no `correlationId` (it already travels as an HTTP response header). Clients branch on `code`, so treat codes as public API.

`details` is present when the source carried structured information: field issues (`ValidationError`, a request-origin ZodError) or a 4xx `AppError`'s own `details`. A Nest `BadRequestException` also maps to `VALIDATION_ERROR` but has no `details` key, so **branch on `code`, never on the presence of `details`**.

Examples:

```ts
{ code: 'POST_NOT_FOUND', message: 'Post p-42 not found', details: { postId: 'p-42' }, traceId: '…' }
{ code: 'VALIDATION_ERROR', message: 'Validation failed', details: [{ path: 'title', message: '…' }] }
{ code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' }   // a 5xx in production: fixed text
```

Every error response carries `Cache-Control: no-store`.

## 5. The error taxonomy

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
| `RateLimitedError` | `InfrastructureError` | `RATE_LIMITED` | 429 | infrastructure | **yes** |
| `BadGatewayError` | `InfrastructureError` | `BAD_GATEWAY` | 502 | infrastructure | **yes** |
| `ServiceUnavailableError` | `InfrastructureError` | `SERVICE_UNAVAILABLE` | 503 | infrastructure | **yes** |
| `TimeoutError` | `InfrastructureError` | `TIMEOUT` | 504 | infrastructure | **yes** |

Every `AppError` has: `category`, `code`, `httpStatus`, `retryable`, optional `details`, optional `cause`, a `name` equal to the subclass name (non-enumerable), two getters and one method that decide what the client sees:

- `exposeDetails` (default `httpStatus < 500`): may `details` be sent.
- `exposeMessage` (default `httpStatus < 500`): may `message` be sent as written.
- `toClientDetails()` (default: `details`): the projection actually sent.

Notes:

- **401 and 403 are category `infrastructure`**, not domain. Keep that in mind when reading `errorsByCategory`.
- **503 vs 504:** 503 means the call was not attempted (dependency down, breaker open); 504 means it was attempted and was too slow. 502 means the upstream answered with something invalid.
- `retryable` is for **internal consumers** (workers, retry policies). It never reaches the client: check `err instanceof AppError && err.retryable`. It is typed `boolean`, so unlike `httpStatus` and `category` TypeScript does not stop a subclass from flipping it; treat it as convention.
- An `AppError` whose `httpStatus` is not an integer in 400–599 (a literal-type bypass) is answered as Unknown: 500 `INTERNAL_ERROR`, reported and counted in `mapperFailures`; its own code and category do not ride along.

## 6. Which class do I throw?

- Entity does not exist (also right when you must not reveal that it exists) → `NotFoundError`.
- State clash: duplicate, invalid transition → `ConflictError`.
- Permanently gone (deleted account, expired link) → `GoneError`.
- Stale ETag or version in a conditional request → `PreconditionFailedError`.
- Input invalid and you detected it yourself → `ValidationError` with a `FieldError[]` (required argument).
- Input failed a Zod DTO → do nothing: the pipe throws, the mapper answers 400.
- A well-formed request that a business rule rejects (insufficient balance) → `UnprocessableEntityError`.
- Not authenticated → `UnauthorizedError`. Authenticated but not allowed → `ForbiddenError`.
- Throttled → `RateLimitedError`.
- Dependency down or breaker open → `ServiceUnavailableError`. Dependency too slow → `TimeoutError`. Upstream returned garbage → `BadGatewayError`.
- Nothing fits → section 7.6.

## 7. Recipes

### 7.1 Throw directly

```ts
import { NotFoundError, ConflictError } from '<infrastructure>/errors';

const post = await this.posts.findById(id);
if (!post) throw new NotFoundError(`Post ${id} not found`, { postId: id });
if (post.version !== expected) throw new ConflictError('Post was modified concurrently');
```

Constructor for every class except `ValidationError`: `(message, details?, options?)`, with `options = { cause?: unknown }`. A common mistake is passing the cause as the second argument: it would become `details`.

### 7.2 A domain-specific subclass (override only `code`)

```ts
// posts/domain/post.errors.ts
import { NotFoundError, ValidationError } from '<infrastructure>/errors';

export class PostNotFoundError extends NotFoundError {
  override readonly code = 'POST_NOT_FOUND';
  constructor(postId: string, options?: { cause?: unknown }) {
    super(`Post ${postId} not found`, { postId }, options);
  }
}

export class InvalidPostStateError extends ValidationError {
  override readonly code = 'INVALID_POST_STATE';   // constructor inherited: (message, FieldError[], options?)
}
```

Status, category and retryable are inherited, and `instanceof NotFoundError` / `instanceof AppError` still hold, so the mapper treats it as case 1. Rules for codes:

- UPPER_SNAKE_CASE, unique across the application, prefixed with the domain (`POST_NOT_FOUND`, not `NOT_FOUND`).
- Static literals only. A code built from data grows the metrics map; past 500 distinct codes the rest fold into `_OTHER` (and `codesOverflowed` counts them).
- Never reuse a built-in or fallback code for a different meaning (`NOT_FOUND`, `CONFLICT`, `VALIDATION_ERROR`, `GONE`, `BAD_GATEWAY`, `INTERNAL_ERROR`, `CLIENT_ERROR`, …).
- Do not redeclare `httpStatus` or `category`: TypeScript rejects it.

### 7.3 Validation

- **Request input:** use a `createZodDto()` DTO. You write no error code at all.
- **By hand:** `throw new ValidationError('Validation failed', [{ path: 'author.email', message: 'Already registered' }])`. `path` is dotted (`tags.0`, never `tags[0]`); an empty string is a root-level issue.
- **Business rule:** `throw new UnprocessableEntityError('Insufficient funds', { balance: 10, required: 25 })`.
- **Not request input** (a job, an upstream payload): `validate()` and `schema.parse()` throw an unflagged ZodError, which the mapper reports as a defect (500). Catch it where you can add context and rethrow a proper `AppError`.

### 7.4 Wrapping lower-level failures (adapters and repositories)

Translate driver and SDK errors at the infrastructure boundary, so domain code never sees them:

```ts
try {
  return await this.redis.get(key);
} catch (e) {
  if (e instanceof AppError) throw e;                 // do not double-wrap
  throw new ServiceUnavailableError(
    'Cache unavailable',
    { operation: 'get', key },                         // logged; withheld from the client on 5xx
    { cause: e },                                      // the real root cause
  );
}
```

Put safe, user-facing wording in `message` and diagnostics in `details` or `cause`. A 5xx `message` is replaced for the client anyway, but write it as if it were not.

### 7.5 Controlling what the client sees

```ts
// A 5xx whose message is written for end users (rare):
export class MaintenanceWindowError extends ServiceUnavailableError {
  override readonly code = 'MAINTENANCE_WINDOW';
  override get exposeMessage(): boolean { return true; }
}

// Never ship the whole entity a careless caller put in details:
export class EmailTakenError extends ConflictError {
  override readonly code = 'EMAIL_TAKEN';
  override toClientDetails(): unknown { return { field: 'email' }; }
}
```

To send `details` on a 5xx, override `get exposeDetails()` the same way. The log always receives the full `details`.

### 7.6 A status that has no class

`DomainError` and `InfrastructureError` are abstract and the mapper accepts any `AppError`, so a class can set its own `code` and `httpStatus`. That goes beyond the documented pattern of overriding only `code`; prefer adding the new row inside the Errors module (class, fallback-table row, export, test) so the taxonomy stays in one place.

### 7.7 Where to put your error classes (suggested)

One file per domain, such as `<domain>/domain/<domain>.errors.ts`. Other modules import them from there; they import the base classes only from the Errors `index.ts`.

## 8. What the client actually sees

Environment rule: **internals are exposed only when `getEnvironment()` is `development` or `test`.** `staging`, `production` and any other value behave like production. Stack traces appear only in `development`. Config validates the environment to exactly `development`, `staging`, `production` or `test`.

| What was thrown | Status / code | `message` | `details` |
|---|---|---|---|
| `AppError`, 4xx | its own | its own (clipped to 1000) | `toClientDetails()`, all environments |
| `AppError`, 5xx | its own | fixed text by status (`exposeMessage` opts in); real message in dev/test | withheld (dev/test, or `exposeDetails` override) |
| `AppError` with an impossible `httpStatus` | 500 `INTERNAL_ERROR` | `Internal server error` | none |
| Nest `HttpException`, 4xx | from the table below | original text (array messages joined with `; `) | never |
| Nest `HttpException`, 5xx | from the table below | dev/test: original; otherwise fixed text by status | never |
| http-errors-style 4xx (`status` or `statusCode`, `expose: true`), raised outside Nest | from the table below | original text | never |
| request-origin `ZodError` | 400 `VALIDATION_ERROR` | `Validation failed` | `FieldError[]` |
| any other `ZodError`, or anything else (Unknown) | 500 `INTERNAL_ERROR` | `Internal server error` (always fixed) | dev/test: `{ name, message }` (+ `stack` in development); otherwise absent |

Fixed text by status: 501 `Not implemented`, 502 `Bad gateway`, 503 `Service unavailable`, 504 `Gateway timeout`, anything else `Internal server error`. A 4xx `AppError` that hides its message gets `Request could not be processed`.

A ZodError is recognized by its contract (`name === 'ZodError'` and an `issues` array), not by `instanceof`, so errors from another copy of zod still work; whether it is a 400 depends only on the request-origin flag. An object that merely looks like an `AppError` but is not an `instanceof AppError` is Unknown.

**Fallback table for `HttpException` / http-errors statuses:**

| Status | Code | Category |
|---|---|---|
| 400 | `VALIDATION_ERROR` | validation |
| 401 / 403 | `UNAUTHORIZED` / `FORBIDDEN` | infrastructure |
| 404 | `NOT_FOUND` | domain |
| 405 / 406 | `METHOD_NOT_ALLOWED` / `NOT_ACCEPTABLE` | validation |
| 408 | `REQUEST_TIMEOUT` | infrastructure |
| 409 / 410 / 412 | `CONFLICT` / `GONE` / `PRECONDITION_FAILED` | domain |
| 413 / 415 / 422 | `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` / `UNPROCESSABLE_ENTITY` | validation |
| 429 | `RATE_LIMITED` | infrastructure |
| 500 / 501 / 502 | `INTERNAL_ERROR` / `NOT_IMPLEMENTED` / `BAD_GATEWAY` | infrastructure |
| 503 / 504 | `SERVICE_UNAVAILABLE` / `TIMEOUT` | infrastructure |
| other 4xx | `CLIENT_ERROR` | validation |
| other 5xx | `INTERNAL_ERROR` | infrastructure |

A client mistake is never reported as `INTERNAL_ERROR`, so alerts keyed on that code do not fire on user error. The classes and the fallback table agree on code and category for 410, 412, 422 and 502.

**Size caps (anti-amplification):** `message` 1000 chars; at most 50 `details` entries (the rest collapse into one `{ path: '', message: 'N more errors omitted' }` entry, added only to FieldError-shaped arrays); at most 8 KB serialized (an oversized object becomes `{ truncated: true }`, an oversized array keeps its leading entries); each Zod issue path and message 200 chars; only the first 50 Zod issues are even read.

## 9. Logging

The filters are the one guaranteed logging call site. The level follows the outcome:

| Outcome | Level | Message | Stack |
|---|---|---|---|
| Unknown (real defect) | ERROR | `Unhandled exception` | yes |
| Any 5xx | ERROR | `Request failed` | yes |
| 401 / 403 / 429 | WARN | `Request rejected` | no |
| Any other 4xx | INFO | `Request rejected` | no |

Metadata is `{ code, status }` (plus `errorName` for WARN and INFO). The WebSocket filter prefixes messages with `WS `. Throw and let it propagate: logging first duplicates the line and pollutes alerts. Alert on `level=error` and it will mean something.

**Rate limit (F-03).** During a Redis or database outage the same error would otherwise produce thousands of ERROR lines with stacks per second and amplify the incident. Each key `(channel, category, status, code, error class name)` may log at most **50 ERROR, 20 WARN or 20 INFO lines per 10 seconds**. The next line that gets through carries `suppressedSincePrevious: N`, so nothing is hidden silently. The metrics are never limited: counts stay exact. The HTTP and WS filters keep separate budgets; at most 256 keys are tracked.

## 10. Metrics

`ERRORS_METRICS_COLLECTOR` exposes `record(category, status, code)` and `getMetricsSnapshot()` (plus the optional `recordMapperFailure()` and `recordLogSuppressed()` the reporter uses):

```ts
{
  errorsTotal: number;
  errorsByCategory: { domain; validation; infrastructure; unknown: number };
  errorsByCode: Record<string, number>;     // at most 500 distinct codes, then folded into '_OTHER'
  errorsByStatus: Record<number, number>;
  mapperFailures: number;                   // the mapper fell back to a generic 500: always a defect
  logsSuppressed: number;                   // log lines withheld by the rate limit
  codesOverflowed: number;                  // errors folded into '_OTHER': the code cap is too low
}
```

- Counters are in-process; each snapshot is a fresh copy. There is intentionally **no `getHealth()`**: the module has no connection to check.
- **`errorsByCategory.unknown` is the number to alert on:** it increments only for a true unclassified defect (including an unflagged ZodError and an impossible `httpStatus`).
- Every exception that reaches a filter is counted, including routing 404s and validation 400s.
- A Metrics module polls the snapshot through the token. Errors never depends on Metrics or Health.

## 11. Trace spans

For a server-side failure (5xx or Unknown) the reporter calls Tracing's `recordSpanError(error)`: it records the exception (type, message, stack) on the **active** span and sets it to ERROR. HTTP auto-instrumentation alone only flips the span from the response status, so a failed trace had no stack. Client errors never mark a span. The call is a no-op with tracing disabled, no active span or an unsampled span, and never throws. Only Tracing talks to OpenTelemetry, which is why Errors calls this function instead of importing `@opentelemetry/api`. The `traceId` in the response body is the active span's id, so it matches the logs; it is omitted when no span is active.

## 12. WebSockets

`GlobalExceptionFilter` is global; `WsExceptionFilter` is **not**, because global registration does not reliably reach gateways. Apply it per gateway:

```ts
@UseFilters(WsExceptionFilter)
@WebSocketGateway()
export class ChatGateway { /* … */ }
```

It uses the same mapper and the same `ErrorReporter` (log policy, rate limit, metrics, span marking) and does `client.emit('error', body)` with the identical `ErrorResponseBody`. It never throws if the client is gone. The final event name and payload belong to the future Realtime module. A gateway's `@MessageBody()` is not reliably covered by the global validation pipe, so validate explicitly there.

## 13. Outside HTTP and WS: workers, cron, event handlers, RPC

For a non-HTTP host (rpc, graphql) `GlobalExceptionFilter` still logs and counts the error, then **re-throws the original exception**. Code that runs outside a Nest request pipeline (queue processors, schedulers, event listeners) never passes through these filters: nothing is mapped, logged or counted for you. Recommended pattern (not provided by the module):

```ts
try {
  await this.handle(job);
} catch (e) {
  const retryable = e instanceof AppError && e.retryable;   // decide your policy for non-AppError explicitly
  this.logger.error('Job failed', e, { retryable });
  throw e;                                                  // let the queue's retry and backoff decide
}
```

If you want worker failures in the same dashboard, call `metrics.record(category, status, code)` yourself through `ERRORS_METRICS_COLLECTOR`.

## 14. Wiring, DI and platform

- `AppModule` imports `ErrorsModule` once, plainly: no `forRoot()`, no options. It is `@Global()`, so `ERROR_MAPPER` and `ERRORS_METRICS_COLLECTOR` are injectable anywhere (`@Inject(ERROR_MAPPER) private readonly mapper: ErrorMapper`).
- It provides `APP_FILTER → GlobalExceptionFilter`. Do not add another global HTTP filter, and avoid controller-level filters that would swallow errors before it.
- Config and Logger must be registered globally before anything is thrown: the mapper needs `CONFIG_SERVICE`, the filters need `LOGGER_SERVICE`.
- **Platform: Express** (`http/bootstrap/platform.adapter.ts`). The HTTP filter writes through the Express response API (`status().json()`, `headersSent`, `setHeader`, `destroy`). A project that swaps to Fastify must swap this send/abort pair together with that file, or error responses will never be sent.
- If headers were already sent (streaming) the filter does not write a second response: it logs and destroys the connection. A `details` value that cannot be serialized (circular, BigInt) is dropped at send time and the client still gets the right status, code and message.

## 15. Testing your domain errors

Unit level:

```ts
await expect(service.get('p-42')).rejects.toMatchObject({ code: 'POST_NOT_FOUND', httpStatus: 404 });
await expect(service.get('p-42')).rejects.toBeInstanceOf(NotFoundError);
```

Mapper level, with no Nest at all (the pattern `hardening.spec.ts` uses):

```ts
const mapper = new ErrorMapperService({ getEnvironment: () => 'production' } as unknown as ConfigService);
const r = mapper.mapToErrorResponse(new PostNotFoundError('p-42'));
expect(r).toMatchObject({ status: 404, category: 'domain', body: { code: 'POST_NOT_FOUND' } });
```

End to end: build a Nest testing module with the real `ConfigModule` (static source), a global Logger stub providing `LOGGER_SERVICE`, and `ErrorsModule`; create the app and assert the response status and body (strip `traceId` before deep-equal comparisons), that the logger was called **once** at the expected level, and `getMetricsSnapshot()` for category, code and status. Use a fresh app per test.

Gotchas:

- **A stubbed `CONFIG_SERVICE` must implement `getEnvironment()`.** If it does not, the mapper no longer swallows the failure silently: you get a generic 500 `INTERNAL_ERROR`, a `mapperFailures` count and a logged cause.
- **A hand-made ZodError thrown at the filter must carry the flag** to be a 400: `Object.defineProperty(err, 'requestValidation', { value: true })`. Without it the expected 400 becomes a 500.
- **Fake metrics** only need `record` and `getMetricsSnapshot`; the other two methods are optional on the port.
- **Time:** build a reporter with `new ErrorReporter(logger, metrics, { throttle: new LogThrottle(10_000, 256, clock.now) })` to test the rate limit deterministically; pass `recordSpanError` in the options to observe span marking.
- Errors' own specs may not import a sibling module (Validation, HTTP, …); put cross-module checks in the module that owns that side.

Specs in the module: `domain/app-error.spec.ts` (taxonomy and type locks), `mapping/error-mapper.service.spec.ts` (the four cases), `review-regressions.spec.ts` (R-01…R-13), `hardening.spec.ts` (H-01…H-13, post-review), `errors.module.spec.ts` (DI and `@Global`), `boundary.spec.ts`, `integration/*` (real Validation and HTTP against the real filter), plus the filter and metrics specs.

## 16. Boundary rules (enforced by `boundary.spec.ts`)

The spec scans the production sources and fails if the module:

- touches `process.env`, or uses `Symbol.for()` (tokens are plain `Symbol()`);
- declares any `ERROR_*` / `ERRORS_*` token outside `errors.tokens.ts`;
- builds its own redaction or serialization logic (that stays in Logger);
- imports anything outside its own folder except Config, Tracing and Logger, or npm and Node packages;
- depends on Metrics or Health (they depend on Errors, never the reverse);
- exports internals such as `ErrorMapperService`, the metrics service or the status map from `index.ts`.

The spec does not scan `*.spec.ts` files, so the "no sibling imports in Errors' specs" rule is a review rule, not an automated one.

## 17. Do and don't

| Don't | Do instead |
|---|---|
| `throw new HttpException(...)` or `throw new Error('not found')` in domain code | Throw the matching `AppError` subclass |
| Put hosts, SQL, ids of others or secrets in `message` | Generic message; context in `details` (5xx: withheld) or `cause` |
| Catch, log, then rethrow | Let it propagate; the filter reports once |
| `new ServiceUnavailableError('db down', driverError)` | `new ServiceUnavailableError('db down', undefined, { cause: driverError })` |
| Subclass and override `httpStatus` or `category` | Override only `code` |
| Build codes from data | Static string literals |
| Reuse a generic code like `NOT_FOUND` for every domain | One specific code per case: `POST_NOT_FOUND` |
| `Schema.parse(req.body)` in a controller | A `createZodDto()` DTO |
| Business-rule rejection as `ConflictError` | `UnprocessableEntityError` (conflict is for state clashes) |
| Rely on a 5xx `message` reaching the client | Put the client-facing meaning in the `code`, or opt in with `exposeMessage` |
| Put a whole entity in `details` | Override `toClientDetails()` with an allow-list |
| Branch on the presence of `details` | Branch on `code` |
| Import `ErrorsModule` or an internal path from a feature | Import from `index.ts` only |
| Duck-type an `AppError`-like object | Only `instanceof AppError` counts |

## 18. Operating it

Suggested alerts (from the metrics snapshot and the logs):

- any increase in `errorsByCategory.unknown`: a real defect, an unflagged ZodError or an impossible `httpStatus`;
- `mapperFailures` above 0: the error pipeline itself is broken (a config stub, a hostile exception object, a bad subclass);
- `codesOverflowed` above 0: raise the code cap or find a code built from data;
- a spike in `logsSuppressed`: an outage is under way, look at the line carrying `suppressedSincePrevious`;
- a 5xx ratio above your SLO for several minutes.

Triage:

| Symptom | Look at |
|---|---|
| Client got a generic 500 for something that should be a 400 | Was the ZodError raised outside the pipe (flag missing)? Logged as `Unhandled exception` with the issues |
| Client got `Service unavailable` with no hint | By design for 5xx; the real message is in the log line with the same `code` and `traceId` |
| `mapperFailures` is rising | The `Error mapper failed` log line: its cause names the failing config call or the bad subclass |
| A trace shows ERROR with no stack | `recordSpanError` was not reached: the error did not go through the filters (worker, cron) |
| `_OTHER` in `errorsByCode` | A code built from data, or more than 500 real codes |

## 19. Known limits and open decisions

- **Express only:** see section 14.
- **Explicit internals flag (F-11) not implemented:** exposure depends on the validated environment value. A dedicated flag would need a new Config namespace and a change to Errors' DI shape; decide before adding it.
- **`retryable` is not type-locked** (section 5).
- **Three log limiters exist** (Errors, HTTP, and the Cache and Database ones). Errors (Layer 1) cannot import those; consolidating needs a decision on where a Layer-1-importable helper lives.
- **The Zod-error contract is encoded twice:** Validation exposes `isZodErrorLike` for modules above it; Errors keeps a private copy because it may not import a sibling. Do not unify them by importing.
- **Workers and cron are not covered** by the filters (section 13).

## 20. What changed after the review

| Finding | Change |
|---|---|
| F-01 | Only a request-origin ZodError (flag set by Validation's pipe and API Infrastructure's pagination decorators) is a 400; any other is Unknown (500) |
| F-03 | Per-key log rate limit with a suppressed count; metrics stay exact |
| F-04 | A 5xx `AppError` message is replaced by fixed text outside development/test; `exposeMessage` opts in |
| F-05 | `toClientDetails()` projection and an 8 KB serialized cap on `details` |
| F-06 | A failing mapper is logged (rate-limited) and counted in `mapperFailures` |
| F-07 | Code cap 100 → 500, with `codesOverflowed` |
| F-10 | New classes `GoneError`, `PreconditionFailedError`, `UnprocessableEntityError`, `BadGatewayError`; 412 in the fallback table |
| F-12, F-14, F-15 | Zod issues sliced before mapping; the omitted marker only on FieldError arrays; one shared `ErrorReporter` |
| F-13 | An impossible `httpStatus` is answered as Unknown and reported |
| F-16 | `details` documented and pinned as optional for every code |
| F-17 | Server-side failures mark the active span via Tracing's `recordSpanError` |
| F-02, F-08, F-09 | No change needed (Express is the declared platform; Resilience sets `Retry-After`; the trace id comes from the active span) |
| F-11 | Deliberately not changed (section 19) |
