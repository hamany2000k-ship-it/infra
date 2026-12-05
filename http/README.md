# HTTP module — `src/infrastructure/http`

The HTTP module is the platform layer that every request passes through **before** your domain code runs, plus a handful of things that happen **around** it: CORS, proxy trust, request timeout, compression, body parsing, correlation and request context, health probes, webhook signature verification, and graceful shutdown.

This README is the complete reference for maintainers and reviewers: what the module does, how it is built, why it is built that way, how to configure and operate it, what is tested, and what is still open.
For day-to-day use from a domain, read [`HTTP_MODULE_GUIDE.md`](./HTTP_MODULE_GUIDE.md) instead (shorter, task-oriented).

> **Status (25 Oct 2026).** All 21 HTTP spec files and `errors/integration/http-errors.integration.spec.ts` passed on the project's own `npm test` run. Added afterwards and **not yet run**: `errors/integration/http-contracts.integration.spec.ts` and the `api:skipEnvelope` change to the health controller. Nothing boots `HttpModule` itself in a test yet (see §12 and §13).

---

## Contents

1. [What it does and does not do](#1-what-it-does-and-does-not-do)
2. [Where it sits](#2-where-it-sits)
3. [Request pipeline](#3-request-pipeline)
4. [Directory layout](#4-directory-layout)
5. [Components in detail](#5-components-in-detail)
6. [Configuration reference](#6-configuration-reference)
7. [Public API](#7-public-api)
8. [Operating it](#8-operating-it)
9. [Security notes](#9-security-notes)
10. [Performance notes](#10-performance-notes)
11. [Logs and metrics](#11-logs-and-metrics)
12. [Testing](#12-testing)
13. [Known gaps and roadmap](#13-known-gaps-and-roadmap)
14. [Upgrade notes (behaviour changes)](#14-upgrade-notes-behaviour-changes)
15. [Design decisions](#15-design-decisions)

---

## 1. What it does and does not do

**Owns**

| Area | What the module provides |
|---|---|
| Platform bootstrap | CORS, `trust proxy`, compression, body parsers with a size limit, a drain header, a whole-request timeout |
| Request-scoped state | Correlation id binding (through Tracing) and `RequestContext` (`locale`, `clientVersion`) |
| Logger wiring | Mounts Logger's `LoggerMiddleware` on all routes; backfills `userId` into the log context after authentication |
| Health | `GET /health/live`, `GET /health/ready`, and the `READINESS_PROVIDER` extension point |
| Webhooks | `WebhookVerificationGuard` and constant-time signature helpers |
| Shutdown | `installGracefulShutdown()`: readiness flips first, listener drains, then the app closes |
| Observation | `getHttpMetricsSnapshot()` (pull-style counters) |

**Does not own** (and must not grow into)

| Concern | Owner |
|---|---|
| Authentication, identity, `AuthGuard`, `@Public()`, security headers, Host validation, HTTPS enforcement | Security |
| Turning errors into responses | Errors |
| Response envelope `{ data, meta }`, pagination, filtering, versioning | API Infrastructure |
| Writing log lines, redaction, transports | Logger |
| Trace context derivation and propagation | Tracing |
| Aggregating dependency health | A future Health module |
| Load shedding, rate limiting, slow-client hardening | Resilience (only if the app includes it) |
| Multipart / file uploads | Not handled anywhere in this module |

---

## 2. Where it sits

HTTP is a **Layer 1 sibling**. Its production code imports only three other modules, and only through their public `index.ts`:

```
http ──► config   (ConfigModule.forFeature, CONFIG_SERVICE, schema primitives)
http ──► logger   (LoggerMiddleware, LOGGER_SERVICE, enrichLogContext)
http ──► tracing  (deriveContext, runWithContext)
```

It never imports Errors, Security, API Infrastructure or any Layer 2+ module. `boundary.spec.ts` enforces this. Cooperation with those modules happens through **tokens and metadata keys**, which is why each one is documented and pinned by a test:

| Contract | HTTP side | Other side | Pinned by |
|---|---|---|---|
| Probes need no bearer token | health routes carry `security:isPublic` | Security's `@Public()` | `http-contracts.integration.spec.ts` |
| Probe body is not wrapped | health routes carry `api:skipEnvelope` | API Infrastructure's `@SkipEnvelope()` | `http-contracts.integration.spec.ts` |
| Errors' wire shape | timeout 503 body is hand-built as `{ code, message }` | Errors' `ErrorResponseBody` | `http-errors.integration.spec.ts` |
| Body-parser failures become API errors | throws Nest `HttpException` subtypes | Errors maps them (413 / 415 / 400) | `http-errors.integration.spec.ts` |
| Trust proxy | reads `security.trustProxy` at boot | Security's config namespace | `platform.adapter.spec.ts` |
| Webhook secret and tolerance | reads `security.webhookSigning.*` | Security's config namespace | `webhook-verification.guard.spec.ts` |
| Authenticated user in logs | reads `req.user.id` or `req.user.sub` | set by Security's `AuthGuard` | `logger-auth-enrichment.interceptor.spec.ts` |
| Readiness aggregation | injects `READINESS_PROVIDER` (`@Optional()`) | implemented by a Health module (not built) | `health.controller.spec.ts` |

The cross-module specs live in `errors/integration/` because Errors is the module allowed to know both sides; HTTP's own specs may not import siblings.

---

## 3. Request pipeline

```
 client
   │
   ▼
 [0] Resilience (only if included)  load shedding, slow-client hardening      configureResiliencePlatform
 [1] CORS                           effectively first, incl. OPTIONS          configureHttpPlatform
 [2] drain                          `Connection: close` once shutting down    configureHttpPlatform
 [3] timeout                        503 after http.timeout.requestMs          configureHttpPlatform
 [4] compression                    gzip/brotli ≥ 1 KB, skips SSE             configureHttpPlatform
 [5] body parsers                   json (+json), urlencoded, rawBody capture configureHttpPlatform
 [6] body-parser error normalizer   400 / 413 / 415 as Nest exceptions        configureHttpPlatform
   │
   ▼  ── Nest middleware (HttpModule.configure) ──
 [7] TraceBindingMiddleware         bind Tracing context, echo correlation id
 [8] RequestContextMiddleware       bind locale / clientVersion
 [9] LoggerMiddleware               bind log context (writes no line)
 [10] Security middleware           headers, Host validation, HTTPS check     SecurityModule
   │
   ▼
 [11] Guards                        Security's AuthGuard, your guards
 [12] Interceptors                  LoggerAuthEnrichment (userId), EnvelopeInterceptor
 [13] Pipes → handler → your domain code
```

Why the order is a contract:

- Everything registered with `app.use()` right after `NestFactory.create()` runs **before** every `configure()`-registered Nest middleware. Steps 1–6 are therefore `app.use()` calls so that the timeout can bound CORS and body parsing, and the body is already parsed by the time Nest middleware runs.
- `app.enableCors()` mounts CORS at an effectively-first position regardless of call order, which is what makes it safe to call after `ConfigService` exists.
- Guards run after **all** middleware, so `req.user` does not exist when `LoggerMiddleware` runs. That is why `userId` is added by an interceptor after guards, not by the middleware.
- `HttpModule` must be imported **before** `TracingModule` and `LoggerModule` in `AppModule`, so the HTTP drain finishes before `app.close()` triggers their `OnApplicationShutdown` hooks.

---

## 4. Directory layout

```
http/
├── index.ts                         public barrel — the only allowed import path
├── http.module.ts                   @Global module: middleware, interceptor, health controller
├── http.tokens.ts                   REQUEST_CONTEXT_SERVICE, REQUEST_CONTEXT_STORE, READINESS_PROVIDER
├── bootstrap/
│   └── platform.adapter.ts          configureHttpPlatform(app): CORS, trust proxy, drain, timeout, compression, parsers
├── config/
│   ├── http.schema.ts               Zod schema for the `http.*` namespace (boot-time validation)
│   └── cors.config.ts               builds CorsOptions from config
├── context/
│   ├── request-context.port.ts      RequestContext / RequestContextService types
│   ├── request-context.store.ts     the single AsyncLocalStorage + runWithRequestContext / getRequestContext
│   ├── request-context.service.ts   DI wrapper over the same store
│   └── locale.util.ts               Accept-Language parsing and locale / clientVersion sanitizing
├── health/
│   ├── health.controller.ts         /health/live and /health/ready
│   ├── health.metadata.ts           route-metadata keys shared with Security and API Infrastructure
│   ├── readiness-gate.ts            cache + single-flight + timeout around a ReadinessProvider
│   └── readiness-provider.port.ts   ReadinessProvider / ReadinessResult / ReadinessStatus
├── interceptors/
│   └── logger-auth-enrichment.interceptor.ts   userId → log context after guards
├── middleware/
│   ├── timeout.middleware.ts        whole-request timeout (503)
│   ├── drain.middleware.ts          Connection: close while shutting down
│   ├── body-parser.config.ts        json / urlencoded + rawBody capture
│   ├── body-parser-error.middleware.ts   400 / 413 / 415 → Nest exceptions
│   ├── trace-binding.middleware.ts  correlation id in, bound context, header out
│   └── request-context.middleware.ts     locale / clientVersion into the context
├── observation/
│   └── http.observation.ts          getHttpMetricsSnapshot()
├── shutdown/
│   ├── http-shutdown.hook.ts        installGracefulShutdown()
│   └── shutdown-state.ts            process-wide "draining" flag
├── util/
│   ├── headers.util.ts              firstHeaderValue / firstQueryValue / pathOnly
│   └── log-throttle.ts              fixed-window log limiter
├── webhook/
│   ├── webhook-verification.guard.ts     abstract guard (secret resolution, verification, rejection hook)
│   └── webhook-signature.util.ts         hmacSha256Hex / safeEqualHex / isTimestampWithinTolerance
└── *.spec.ts                        21 spec files, one next to each unit (see §12)
```

---

## 5. Components in detail

### 5.1 `configureHttpPlatform(app)` — `bootstrap/platform.adapter.ts`

Called once from `main.ts` after `NestFactory.create()` and before `app.listen()`. In order, it:

1. reads the `http` config namespace and resolves the Logger (optional — the module still configures itself without one);
2. `enableCors(buildCorsOptions(http))`;
3. sets Express `trust proxy` from `security.trustProxy` (default `false` when Security registers nothing) and **warns in production** when it is off;
4. registers the drain middleware, the timeout middleware (with a throttled warning + counter), compression and the body parsers.

Targets Express concretely. A Fastify project must replace this one file.

### 5.2 CORS — `config/cors.config.ts`

- `origin`: a literal `'*'` becomes `Access-Control-Allow-Origin: *` (not "reflect the request origin"); otherwise the configured list.
- `credentials`: from config; `true` with `*` is rejected at boot by the schema.
- `exposedHeaders: [correlationHeader, 'retry-after']`: without this, browser JavaScript cannot read the correlation id or honour a back-off.
- `maxAge: http.cors.maxAgeSeconds` (default 7200): lets browsers cache the preflight instead of sending an extra OPTIONS before most requests.
- `allowedHeaders` is intentionally unset so the `cors` package reflects `Access-Control-Request-Headers`.
- Configured origins must be **bare origins** (`scheme://host[:port]`, no path, no trailing slash, no default port). Anything else can never equal a browser `Origin` header and is rejected at boot.

### 5.3 Drain header — `middleware/drain.middleware.ts`

While the process is shutting down, every response gets `Connection: close`. Without it a keep-alive client sends its next request on a socket the shutdown sweep is about to close (the classic `ECONNRESET` during a rolling deploy). One boolean read when not shutting down.

### 5.4 Request timeout — `middleware/timeout.middleware.ts`

A factory-produced Express handler (not a `NestMiddleware`) so that it wraps the whole request, including CORS and body parsing.

- After `http.timeout.requestMs` it answers **503** `{ "code": "SERVICE_UNAVAILABLE", "message": "Request exceeded <N>ms" }` with `Retry-After: 1`, `Connection: close`, `Cache-Control: no-store`, and sets `req.timedOut = true`.
- The body is written with Node primitives, outside Nest's exception filter, in Errors' wire shape (compared live against Errors in `http-errors.integration.spec.ts`).
- **Delivery:** the 503 is flushed first; the request and socket are destroyed only after `finish`, with a 1 s backstop. Destroying in the same tick can discard bytes still in the write buffer and turn a clean 503 into a connection reset.
- `onTimeout` is called once per timeout (exceptions swallowed); the platform adapter uses it for a throttled warning and the counter.
- The timer is `unref`'d and cleared on `finish`/`close`.
- **Node cannot cancel running code.** The handler keeps executing after the 503. Cooperating code checks `req.timedOut`; clients that retry a 503'd write need an idempotency key.
- 503 rather than 408 (RFC 9110: server waiting on the client) or 504 (a proxy's upstream-timeout signal): it is retryable and transient, like Errors' `ServiceUnavailableError`.

### 5.5 Compression

`compression` with a fixed 1024-byte threshold, skipping `text/event-stream` (compressing SSE buffers events until the buffer fills). Brotli needs `compression` ≥ 1.8. It costs CPU on this event loop — prefer CDN/ingress compression where one exists.

### 5.6 Body parsing — `middleware/body-parser.config.ts`

- `express.json()` for `application/json` **and** `application/*+json`; `express.urlencoded()` with the **simple** parser by default (`extended: false`) and `parameterLimit` 100. Both use `http.bodyLimit`.
- **Raw body capture:** the parsers' `verify` hook stores the raw `Buffer` on `req.rawBody` (type `RequestWithRawBody`) for JSON and form bodies, because webhook signatures sign the exact bytes, not `JSON.stringify(req.body)`. With `http.rawBody.paths` empty, capture applies to every parsed body (each in-flight request then keeps up to `bodyLimit` bytes alive). With prefixes set (e.g. `/webhooks`), only matching paths keep it. Prefix matching is segment-aware (`/webhooks` matches `/webhooks/stripe`, never `/webhooks-admin`) and ignores the query string.
- **Error normalizer** (`body-parser-error.middleware.ts`, a 4-argument Express error handler placed right after the parsers): http-errors-style errors become real Nest exceptions with **fixed** messages; the original error is attached as `cause` for the log.

| body-parser status | Result |
|---|---|
| 413 (too large, too many fields) | `PayloadTooLargeException` — "Request body is too large" |
| 415 (charset / encoding) | `UnsupportedMediaTypeException` |
| 400 (malformed JSON) | `BadRequestException` — "Malformed request body" (the parser's own text is never sent to the client) |
| other | passed through; Errors maps http-errors-style 4xx itself |
| already an `HttpException` | untouched |

### 5.7 Correlation — `middleware/trace-binding.middleware.ts`

First Nest middleware. Reads the configured correlation header, asks Tracing's `deriveContext()` to sanitize it or generate one (never throws), binds Tracing's context for the rest of the request, and **echoes the id on the response** — even if a later step throws. Domain code reads ids from Tracing, not from HTTP.

### 5.8 Request context — `context/*`, `middleware/request-context.middleware.ts`

A deliberately tiny, frozen, request-scoped store backed by one `AsyncLocalStorage`:

```ts
interface RequestContext { locale?: string; clientVersion?: string }
```

Two ways to read the same store: `getRequestContext()` (plain function) and `REQUEST_CONTEXT_SERVICE` (DI). No `userId` (Security owns identity) and no `correlationId` (Tracing owns it).

Both values are **untrusted client input** and are sanitized in `locale.util.ts`:

| Value | Source (priority) | Accepted | Otherwise |
|---|---|---|---|
| `locale` | 1. `?locale=` 2. `Accept-Language` | `^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,4}$`, ≤ 35 chars | absent |
| `clientVersion` | the configured header (default `x-client-version`) | trimmed, 1–64 printable-ASCII chars | absent |

`Accept-Language` is parsed per RFC 7231: highest `q` wins; ties keep header order; `*` is ignored; **`q=0` means "not acceptable" and is skipped**; a malformed or out-of-range `q` degrades to `1`; at most 32 ranges are inspected. An empty or malformed `?locale=` is treated as absent, so it does not shadow `Accept-Language`. The module checks the *shape* of a tag, not whether you *support* it.

### 5.9 Logger integration

- `LoggerMiddleware` (Logger's own class) is mounted on `forRoutes('*')`. It binds the log context; it does not write a line per request.
- `LoggerAuthEnrichmentInterceptor` (global `APP_INTERCEPTOR`) runs after guards, reads `req.user.id ?? req.user.sub`, stringifies it and calls `enrichLogContext({ userId })`. It is a no-op without `req.user` and passes straight through for non-HTTP execution contexts (gateways, microservice handlers).

### 5.10 Health — `health/*`

| Route | Behaviour |
|---|---|
| `GET /health/live` | Always `200 { "status": "ok" }`; depends on nothing; unaffected by draining (a draining pod is alive) |
| `GET /health/ready` | `503 { status: 'unhealthy' }` as soon as shutdown begins; otherwise the `READINESS_PROVIDER` result through a `ReadinessGate`; `healthy` → 200, anything else (including `degraded`) → 503; always `Cache-Control: no-store` |

- **Public by default:** the controller carries `security:isPublic` and `api:skipEnvelope` (`HEALTH_ROUTE_METADATA`).
- **`ReadinessGate`:** caches each result for `readinessCacheMs` (failures too), shares one in-flight evaluation between concurrent probes (single-flight) and gives up after `readinessTimeoutMs`. A provider that hangs or throws becomes `unhealthy` with a fixed reason (`timeout` / `error`); its message (which may name hosts) is never returned.
- **Body:** `{ status }` only; per-dependency `components` only with `http.health.exposeDetails=true`.
- **No provider registered:** `healthy` by default (HTTP works standalone) — this is **fail-open**. `http.health.failWithoutProvider=true` answers 503 instead, and the controller logs a boot warning in production (or whenever `failWithoutProvider` is on).
- Writing a provider: implement `getReadiness(): Promise<ReadinessResult>` and register `{ provide: READINESS_PROVIDER, useExisting: HealthAggregator }` from the Health module. Domains must not register their own.

### 5.11 Webhooks — `webhook/*`

`WebhookVerificationGuard` is an abstract guard; a concrete one implements `verifySignature(req, secret, toleranceSeconds)`.

1. `resolveSecret(req)` — default `security.webhookSigning.secret`; override for per-provider or rotating secrets. No secret → **503** and `onRejected(req, 'missing-secret')` (a deployment error, not a bad request).
2. `verifySignature(...)` — tolerance from `security.webhookSigning.toleranceSeconds` (default 300).
3. `false` → **403** and `onRejected(req, 'invalid-signature')`. A throwing verifier fails closed (`'verification-error'`). Exceptions from `onRejected` are swallowed.

Helpers: `hmacSha256Hex(secret, ...parts)`, `safeEqualHex(a, b)` (constant time; `false` for malformed hex or length mismatch, never throws), `isTimestampWithinTolerance(ts, toleranceSeconds)`. Replay de-duplication is left to the subclass (use Security's `ReplayProtectionStore`; HTTP cannot import Security).

### 5.12 Graceful shutdown — `shutdown/*`

`installGracefulShutdown(app, options)` is **not** a Nest `OnApplicationShutdown` provider: the HTTP server must drain **before** `app.close()` runs, because `close()` is what triggers every other module's shutdown hook. `main.ts` calls it **instead of** `app.enableShutdownHooks()`.

Sequence on SIGTERM/SIGINT (handled once):

1. `markDraining()` — `/health/ready` is 503 and every response carries `Connection: close`.
2. Wait `drainDelayMs` (default 0) while still serving, so the orchestrator removes the instance from rotation.
3. `server.close()`, then poll every `pollMs` (25 ms) sweeping idle keep-alive sockets until closed or `timeoutMs`; then `closeAllConnections()`.
4. `await app.close()` — business hooks, then Tracing, Logger and the rest in reverse order.
5. Exit `0`, or `1` if anything threw. A hard deadline `drainDelayMs + timeoutMs + closeTimeoutMs` force-exits `1` if something hangs.

Options: `timeoutMs` (required), `drainDelayMs`, `closeTimeoutMs` (10 000), `pollMs`, `signals`, `logger`, and test hooks `onComplete(exitCode)` / `onForceExit(exitCode)`. `isShuttingDown()` is public so domains can refuse new long-lived work.

### 5.13 Observation and log throttle

`getHttpMetricsSnapshot()` returns `{ http_request_timeouts_total, http_shutting_down }`. Request rate, in-flight and event-loop lag belong to Resilience; error counts to Errors. The timeout warning goes through `createLogThrottle` (20 lines / 10 s, then `suppressedSincePrevious` on the next line); the counter is never throttled. It is a local helper because Errors, Cache and Database each carry a similar one and no Layer-1-importable home exists yet.

---

## 6. Configuration reference

Namespace `http`, registered by the module itself through `ConfigModule.forFeature('http', httpConfigSchema)`. Validated at boot; any invalid value aborts startup. Every default is the restrictive choice.

| Key | Type | Default | Notes |
|---|---|---|---|
| `http.cors.origins` | CSV of origins, or `*` | **required** | Bare origins only |
| `http.cors.credentials` | boolean | `false` | `true` with `*` is rejected at boot |
| `http.cors.maxAgeSeconds` | int 0–86400 | `7200` | Preflight cache |
| `http.bodyLimit` | string | `'1mb'` | One global limit, applied before authentication |
| `http.urlencoded.extended` | boolean | `false` | `true` = `qs` parser |
| `http.urlencoded.parameterLimit` | int 1–10000 | `100` | |
| `http.rawBody.paths` | CSV of path prefixes | empty | Empty = every parsed body keeps `rawBody` |
| `http.timeout.requestMs` | positive int | `30000` | |
| `http.correlationHeader` | string | `x-correlation-id` | lowercase |
| `http.clientVersionHeader` | string | `x-client-version` | lowercase |
| `http.health.exposeDetails` | boolean | `false` | |
| `http.health.failWithoutProvider` | boolean | `false` | |
| `http.health.readinessCacheMs` | int 0–60000 | `1000` | `0` disables |
| `http.health.readinessTimeoutMs` | int 100–60000 | `3000` | keep below the probe timeout |

`trust proxy` is **not** an `http.*` key: it is `security.trustProxy` (default `false`; Security refuses `true` in production — use a hop count or CIDR list).

Example production environment (names follow the repo's convention and are *inferred* — confirm against Config's env mapping):

```dotenv
HTTP__CORS__ORIGINS=https://app.example.com,https://admin.example.com
HTTP__CORS__CREDENTIALS=true
HTTP__BODY_LIMIT=256kb
HTTP__RAW_BODY__PATHS=/webhooks
HTTP__TIMEOUT__REQUEST_MS=30000
SECURITY__TRUST_PROXY=1
```

Header names and limits are read once at startup; they are not hot-reloadable.

---

## 7. Public API

Import only from `src/infrastructure/http` (`index.ts`).

| Export | Used by |
|---|---|
| `HttpModule` | `AppModule` only |
| `configureHttpPlatform(app)`, `installGracefulShutdown(app, opts)`, `GracefulShutdownOptions`, `ShutdownLogger` | `main.ts` only |
| `isShuttingDown()` | any domain refusing new long-lived work while draining |
| `getHttpMetricsSnapshot()`, `HttpMetricsSnapshot` | your metrics exporter |
| `getRequestContext()`, `REQUEST_CONTEXT_SERVICE`, `RequestContextService`, `RequestContext` | any domain |
| `WebhookVerificationGuard`, `WebhookRejectionReason`, `RequestWithRawBody` | webhook controllers |
| `hmacSha256Hex`, `safeEqualHex`, `isTimestampWithinTolerance` | webhook guards |
| `LoggerAuthEnrichmentInterceptor` | already global |
| `READINESS_PROVIDER`, `ReadinessProvider`, `ReadinessResult`, `ReadinessStatus` | the Health module |
| `HEALTH_ROUTE_METADATA` | cross-module contract specs |
| `HttpConfig` | readers of the `http` namespace |

Deliberately internal: the request-context store and runner, the timeout / drain / body-parser / CORS builders, `normalizeBodyParserErrors`, `markDraining`, `ReadinessGate`, `HealthController`, the three middleware classes. `boundary.spec.ts` fails if any of them reaches `index.ts`.

---

## 8. Operating it

### 8.1 `main.ts`

```ts
const app = await NestFactory.create<NestExpressApplication>(AppModule);
// configureResiliencePlatform(app);   // only if the app includes Resilience
configureHttpPlatform(app);
installGracefulShutdown(app, {
  timeoutMs: 30_000,          // >= http.timeout.requestMs
  drainDelayMs: 5_000,        // time for the LB to see /health/ready go 503
  closeTimeoutMs: 10_000,
  logger: app.get(LOGGER_SERVICE),
});
await app.listen(3000);
```

`AppModule`: `ConfigModule` → `HttpModule` → `TracingModule` → `LoggerModule` → domains. Do not call `app.enableShutdownHooks()`.

### 8.2 Kubernetes

```yaml
spec:
  terminationGracePeriodSeconds: 60     # > drainDelayMs + timeoutMs + closeTimeoutMs (5 + 30 + 10)
  containers:
    - name: api
      livenessProbe:
        httpGet: { path: /health/live, port: 3000 }
        periodSeconds: 10
      readinessProbe:
        httpGet: { path: /health/ready, port: 3000 }
        periodSeconds: 5
        timeoutSeconds: 4             # > http.health.readinessTimeoutMs (3 s)
```

There is no startup endpoint; use `startupProbe` on `/health/live` if boot is slow.

### 8.3 Production checklist

- [ ] `http.cors.origins` lists the real origins; no `*` with credentials.
- [ ] `SECURITY__TRUST_PROXY` set to the real hop count / CIDRs (the boot warning disappears).
- [ ] `HTTP__RAW_BODY__PATHS` limited to the webhook prefixes.
- [ ] `HTTP__BODY_LIMIT` as small as the API allows.
- [ ] A Health module registers `READINESS_PROVIDER`, or `HTTP__HEALTH__FAIL_WITHOUT_PROVIDER=true`.
- [ ] `drainDelayMs`, `timeoutMs`, `closeTimeoutMs` set and `terminationGracePeriodSeconds` above their sum.
- [ ] Load balancer idle timeout lower than the Node keep-alive timeout (Resilience's hardening sets 65 s against a 60 s ALB, when included).
- [ ] Writes that can be retried carry an idempotency key.

### 8.4 Troubleshooting

| Symptom | Likely cause | Where to look |
|---|---|---|
| Browser JS cannot read `x-correlation-id` | origin not allowed, so no CORS headers at all | `http.cors.origins`; the header is already in `exposedHeaders` |
| App refuses to start, error mentions `cors.origins` | origin has a path, trailing slash or default port | §5.2 |
| 503 `Request exceeded Nms` | handler slower than `http.timeout.requestMs` | the `HTTP request timed out` warning (path, method); check `req.timedOut` |
| 413 on a normal request | body above `http.bodyLimit` | config |
| Webhook answers 503 | `security.webhookSigning.secret` not configured | Security config |
| Webhook answers 403 though the signature is right | `req.rawBody` is `undefined` (wrong content type, or path not under `http.rawBody.paths`) | §5.6 |
| `/health/ready` is always healthy | no `READINESS_PROVIDER` registered | boot warning in production |
| `/health/ready` is 503 during a deploy | draining — expected | `Graceful shutdown started` log |
| `/health/live` body is `{ data, meta }` | `api:skipEnvelope` missing | `http-contracts.integration.spec.ts` |
| `req.ip` is the load balancer's address | `security.trustProxy` is `false` | boot warning |
| `locale` is `undefined` | invalid tag, over-long, or `q=0` only | §5.8 |
| Process exits with code 1 on SIGTERM | a step of shutdown threw or hung | `Graceful shutdown failed` / `exceeded its hard deadline` |
| Warnings about `forRoutes('*')` at boot | Nest 11 / Express 5 route syntax | §13 |

---

## 9. Security notes

- **Untrusted input is bounded:** locale (shape and 35 chars), client version (printable ASCII, 64 chars), `Accept-Language` (32 ranges), form fields (`parameterLimit`), body size (`bodyLimit`).
- **No internals to clients:** body-parser failures use fixed messages; readiness failures use fixed reasons; the timeout body carries only code and message; the production 5xx text for a missing webhook secret is replaced by Errors (pinned in `http-errors.integration.spec.ts`).
- **Unauthenticated surface:** `/health/*` is public by design and returns `{ status }` only unless `exposeDetails` is enabled — enable it only on a route that is not internet-reachable.
- **Webhooks:** verify against `rawBody`, use the constant-time helpers, enforce the tolerance window, fail closed on verifier errors, and add replay de-duplication in the subclass.
- **Proxy trust:** a wrong `trust proxy` value breaks IP-based controls (all clients share the proxy's address, or `X-Forwarded-For` becomes spoofable). Use a hop count or CIDR list.
- **Not done here (owned elsewhere):** security headers, Host validation, HTTPS enforcement, rate limiting, authentication. Confirm each exists in the modules your app includes.
- **Compliance:** if the platform handles health data, make sure Logger never records request bodies or PHI/PII and that retention and audit are covered there.

---

## 10. Performance notes

- The module is stateless and adds a small constant cost per request: one timer, three `AsyncLocalStorage` binds (Trace, Context, Log), header parsing, optional gzip. It scales horizontally by adding instances.
- `rawBody` is kept for every parsed request unless `http.rawBody.paths` is set; set it in production.
- `JSON.parse` is synchronous on the event loop; the global `bodyLimit` bounds the worst case. Keep it small.
- CORS preflights are cached by browsers for `maxAgeSeconds`.
- Compression costs CPU on the same process; compress at the CDN/ingress if you have one.
- `/health/ready` is protected from probe fan-out by the gate (cache, single-flight, timeout).
- Express's default `ETag` and `qs` query parsing run on every request; measure before changing them.

---

## 11. Logs and metrics

| Event | Level | Message | Fields |
|---|---|---|---|
| Request timed out | warn (throttled 20 / 10 s) | `HTTP request timed out` | `method`, `path` (no query), `timeoutMs`, `suppressedSincePrevious` |
| Trust proxy off in production | warn | `Express "trust proxy" is OFF in production …` | — |
| No readiness provider | warn | `No READINESS_PROVIDER is registered …` | production, or `failWithoutProvider` |
| Shutdown started | info | `Graceful shutdown started` | `signal`, `drainDelayMs`, `timeoutMs` |
| Drain budget exhausted | warn | `Drain timeout reached — closing remaining connections` | `timeoutMs` |
| Shutdown complete | info | `Graceful shutdown complete` | — |
| Shutdown failed | error | `Graceful shutdown failed` | error |
| Hard deadline | error | `Graceful shutdown exceeded its hard deadline — forcing exit` | `hardDeadlineMs` |

Metrics (`getHttpMetricsSnapshot()`): `http_request_timeouts_total`, `http_shutting_down` (0/1).

---

## 12. Testing

Run: `npm test -- http` (and `npm test -- errors/integration` for the cross-module specs). Coverage for this folder only:
`npx jest src/infrastructure/http --coverage --collectCoverageFrom="src/infrastructure/http/**/*.ts"`.

### 12.1 Spec inventory (21 files inside `http/`)

| Spec | Covers |
|---|---|
| `boundary.spec.ts` | no deep sibling imports, no higher-layer imports, no `process.env`, no `console.*`, `Symbol()` only in tokens, internals not exported (each rule has a positive control) |
| `config/http.schema.spec.ts` | defaults, origin-only rule, credentials + `*`, numeric coercion and ranges, `rawBody.paths`, health flags |
| `config/cors.config.spec.ts` | origin list vs `*`, credentials, exposed headers, `maxAge`, `allowedHeaders` unset |
| `context/locale.util.spec.ts` | locale / client-version sanitizing, `Accept-Language` (`q=0`, ties, range cap, garbage) |
| `context/request-context.store.spec.ts`, `request-context.service.spec.ts` | `undefined` outside a request, freeze, concurrent isolation, same store for both read paths |
| `middleware/request-context.middleware.spec.ts` | priority rules, empty/invalid `?locale=`, configurable header, untrusted values |
| `middleware/trace-binding.middleware.spec.ts` | generate / reuse / reject ids, response header, custom header name |
| `middleware/timeout.middleware.spec.ts` | in-time response, 503 on overrun, `req.timedOut`, no timer leak |
| `middleware/timeout-delivery.spec.ts` | real sockets: complete 503 on the wire, headers, `onTimeout`, connection closed |
| `middleware/drain.middleware.spec.ts` | pass-through vs `Connection: close` |
| `middleware/body-parser.spec.ts` | 413 / 400 / 415 mapping, messages and `cause`, raw-body capture (all / prefixes / `+json` / form), simple vs extended parser, `parameterLimit` |
| `interceptors/logger-auth-enrichment.interceptor.spec.ts` | `id` vs `sub`, precedence, stringify, missing user, non-HTTP contexts |
| `health/health.controller.spec.ts` | metadata keys, live/ready, draining, status mapping, details hidden/exposed, throwing provider, no-provider modes, boot warnings |
| `health/readiness-gate.spec.ts` | cache, single-flight, hang → timeout, throw → error without message, failures cached |
| `webhook/webhook-signature.util.spec.ts` | RFC 4231 vector, constant-time compare edge cases, tolerance window |
| `webhook/webhook-verification.guard.spec.ts` | valid / tampered / wrong secret / stale / no raw body / throwing verifier / missing secret / `resolveSecret` / `onRejected` |
| `shutdown/http-shutdown.hook.spec.ts` | real server: order, idempotence, in-flight finish, drain delay, forced close, failing `app.close()`, hard deadline |
| `observation/http.observation.spec.ts` | counter and draining gauge |
| `util/log-throttle.spec.ts` | window limits, suppressed count, flood bound |
| `bootstrap/platform.adapter.spec.ts` | CORS options, registration order, trust proxy values and production warning, no-Logger case, throttled timeout logging with path only |

### 12.2 Cross-module specs (live in `errors/integration/`)

- `http-errors.integration.spec.ts` — real Nest/Express app with `configureHttpPlatform()` and the real `ErrorsModule`: 413 / 415 / 400 in Errors' shape (development and production), no JSON-parser text leaked, the timeout 503 is wire-identical to a `ServiceUnavailableError`, timeout logged once with path only, production webhook 503 uses Errors' fixed text.
- `http-contracts.integration.spec.ts` — pins `security:isPublic` and `api:skipEnvelope` against `@Public()` and `@SkipEnvelope()`.

### 12.3 What the last runs showed

- First run on the project (before the fixes): 12 suites, 103 tests — 7 suites (≈ 44 tests) belonged to HTTP.
- Second run: 167 tests in `http/`, 159 passing; the 8 failures were a spec using `app.post('*')`, invalid on Express 5 — fixed in the spec, not in the module.
- Latest reported run: every HTTP suite and `http-errors.integration.spec.ts` **PASS**.
- Coverage (second run): most files 100 % lines; weakest were `body-parser.config.ts` (rawBody path, covered once the specs were fixed), the timeout backstop (lines 88–91), the platform adapter's proxy warning, and **`http.module.ts` / `index.ts` at 0 %** because no test boots the module.

### 12.4 Testing from a domain

`runWithRequestContext` is internal, so domain tests cannot bind a context through the barrel. Inject `REQUEST_CONTEXT_SERVICE` and mock it (`{ getContext: () => ({ locale: 'ar-EG' }) }`); mock `getRequestContext` with `jest.mock('../http', …)` only if you must use the plain form.

---

## 13. Known gaps and roadmap

| Priority | Item |
|---|---|
| High | **Health module** implementing `READINESS_PROVIDER`; until then readiness is fail-open (or always 503 with `failWithoutProvider`) |
| High | **A boot test for `HttpModule`** with Security, Errors, API Infrastructure, Logger and Tracing together (the only way to catch "the envelope wraps the probe"-class bugs early); `http.module.ts` is at 0 % coverage |
| High | Run `http-contracts.integration.spec.ts` and the health `api:skipEnvelope` change on the project's toolchain |
| Medium | Per-route timeout and body limit; `AbortSignal` propagation so a 503'd handler can stop |
| Medium | Request-duration histogram and per-route request counts |
| Medium | Webhook replay de-duplication shipped as a helper (today: subclass + Security's store) |
| Medium | Dynamic, per-tenant CORS origins |
| Low | W3C `traceparent` / OpenTelemetry interop; `tenantId` in the log context |
| Low | Management port for health and metrics |
| Low | Production-only config guards for `http` (no `*` in origins, upper bounds for timeout and body) |
| Low | `forRoutes('*')` syntax for Nest 11 / Express 5 (currently auto-converted with a warning on some versions) |
| Low | `supportedLocales` negotiation and a minimum-client-version policy |
| Info | Express only (E-H4); a Fastify project replaces `platform.adapter.ts` |

---

## 14. Upgrade notes (behaviour changes)

Compared with the module as first delivered:

1. The timeout body is `{ code, message }`, not `{ error, message }`; it now carries `Retry-After`.
2. `/health/ready` returns `{ status }` only by default and answers 503 while draining.
3. `urlencoded` no longer parses nested `a[b]=c` unless `http.urlencoded.extended=true`; `parameterLimit` is 100.
4. `http.cors.origins` entries with a path, trailing slash or default port fail at boot.
5. Invalid or over-long `locale` / `clientVersion` are dropped; `q=0` languages are skipped; an empty `?locale=` is ignored.
6. `GracefulShutdownOptions.onComplete` receives the exit code; new options `drainDelayMs`, `closeTimeoutMs`, `logger`, `onForceExit`.
7. A missing webhook secret answers 503 instead of a configuration error / 403.
8. `HealthController`'s constructor is `(config, logger, readiness?)` (DI only); the unused `HTTP_OPTIONS` token was removed.
9. Health routes now also carry `api:skipEnvelope`.
10. New exports: `isShuttingDown`, `getHttpMetricsSnapshot`, the webhook helpers, `HEALTH_ROUTE_METADATA`, `ShutdownLogger`, `WebhookRejectionReason`.

---

## 15. Design decisions

| Decision | Reason |
|---|---|
| Timeout, drain and body parsing are `app.use()` handlers, not `NestMiddleware` | `app.use()` after `create()` runs before any `configure()` middleware, so only these can bound the whole request |
| Timeout answers 503, not 408 / 504 | 408 means the server waits on the client; 504 is a proxy's signal; 503 is retryable and matches `ServiceUnavailableError` |
| The 503 body is written by hand in Errors' shape | A raw `app.use()` middleware is outside Nest's filter; the integration spec keeps both in sync |
| Socket destroyed after `finish` | Destroying in the same tick can drop buffered bytes (TLS, slow readers) |
| `installGracefulShutdown` instead of `enableShutdownHooks` | Draining HTTP must happen before `app.close()` triggers other modules' hooks |
| Readiness flips before the listener closes (`drainDelayMs`) | Otherwise requests still routed here get connection-refused on every deploy |
| `Connection: close` while draining | Prevents keep-alive clients racing the socket sweep |
| Hard deadline in shutdown | A hung `OnApplicationShutdown` must not leave a zombie; SIGKILL would lose the logs |
| Readiness gate | Probe fan-out must not multiply dependency checks, and one hung dependency must not hang the probe |
| Fixed client-facing messages | Parser and provider error text exposes internals |
| Metadata keys instead of imports for `@Public()` / `@SkipEnvelope()` | HTTP may not import later modules; the keys are pinned by a cross-module spec |
| `locale` / `clientVersion` sanitized | Client-controlled strings reach logs, metrics labels and cache keys |
| `rawBody` only needed for webhooks | Signatures cover raw bytes; scoping it by path limits memory held per request |
| Local log throttle | Errors, Cache and Database each have one; there is no Layer-1-importable home yet |
| Specs for cross-module agreement live in `errors/integration/` | HTTP's own specs may not import siblings |
