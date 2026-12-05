# HTTP Module — Developer Guide

*Updated 25 Oct 2026 for the fixed module (shutdown v2, readiness gate, sanitized request context, webhook helpers) and checked against the real Config, Errors, Security, API Infrastructure and Logger modules. A practical reference for building domains on `http/` without re-reading its source.*

## 1. What the HTTP module is (and is not)

The HTTP module owns everything that happens to a request **before your domain code runs** and a few things that happen **around** it:

- Platform bootstrap: CORS, trust proxy, request timeout, compression, body parsing.
- Request-scoped context: `correlationId` binding (via Tracing) and `RequestContext` (`locale`, `clientVersion`).
- Logger wiring: it mounts Logger's `LoggerMiddleware` on every route and backfills `userId` into log context after authentication.
- Health probes: `/health/live` and `/health/ready`.
- A reusable webhook signature guard pattern.
- Graceful shutdown (drain the HTTP server, then close the app).

It is **not** responsible for: authentication/identity (Security), error-to-response mapping (Errors), response envelopes (API Infrastructure), logging itself (Logger), tracing internals (Tracing), or readiness aggregation (a future Health module).

**Golden rule for domains:** you almost never touch this module. You *consume* three things from it: `getRequestContext()` / `REQUEST_CONTEXT_SERVICE`, `WebhookVerificationGuard`, and (if you are the Health module) `READINESS_PROVIDER`. Everything else is infrastructure that is already wired.

## 2. Quick start — wiring a new application

### 2.1 AppModule

```ts
@Module({
  imports: [
    ConfigModule.forRoot({ /* sources */ }),
    HttpModule,        // ⚠️ MUST come BEFORE TracingModule and LoggerModule
    TracingModule.forRoot(),
    LoggerModule.forRoot({ /* transports */ }),
    // ...your domain modules
  ],
})
export class AppModule {}
```

Why the order matters: on shutdown, `installGracefulShutdown()` drains HTTP first and only then calls `app.close()`, which triggers Tracing's and Logger's `OnApplicationShutdown` hooks. Importing `HttpModule` first keeps that sequence correct.

`HttpModule` is `@Global()`. **Do not re-import it in domain modules.** It depends on `ConfigModule`, `TracingModule` and `LoggerModule` being present in the app.

### 2.2 main.ts

```ts
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { configureHttpPlatform, installGracefulShutdown } from './http';
import { LOGGER_SERVICE } from './logger';
// import { configureResiliencePlatform } from './resilience';   // only if the app includes the Resilience module

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // configureResiliencePlatform(app); // load shedding first, slow-client hardening before listen (Resilience module)
  configureHttpPlatform(app);         // once, right after create(), before listen()
  installGracefulShutdown(app, {      // INSTEAD of app.enableShutdownHooks()
    timeoutMs: 30_000,                // >= http.timeout.requestMs
    drainDelayMs: 5_000,              // let the load balancer see /health/ready go 503
    closeTimeoutMs: 10_000,           // budget for app.close() before a forced exit
    logger: app.get(LOGGER_SERVICE),  // wrap in a small adapter if ILogger's metadata type is stricter
  });

  await app.listen(3000);
}
bootstrap();
```

Rules:

1. Call `configureHttpPlatform(app)` exactly once, after `NestFactory.create()` and before `app.listen()`.
2. **Never** call `app.enableShutdownHooks()` alongside `installGracefulShutdown()`. The latter owns the SIGTERM/SIGINT handlers and calls `app.close()` itself.
3. The app must be an Express app (`NestExpressApplication`). A Fastify project would have to replace `bootstrap/platform.adapter.ts` (erratum E-H4).
4. Set `HTTP__RAW_BODY__PATHS` in production to your webhook prefixes, and `SECURITY__TRUST_PROXY` to the real hop count when you sit behind a load balancer. HTTP logs a warning at boot if trust proxy is off in production.

## 3. The request pipeline (order is the contract)

What runs, in order, for every request:

| # | Layer | Component | Registered by |
|---|-------|-----------|---------------|
| 0 | Express-level | If the app includes the Resilience module: load shedding (before body parsing), slow-client hardening at `listen()` | `configureResiliencePlatform` |
| 1 | Express-level | CORS (effectively first, including OPTIONS preflight) | `configureHttpPlatform` |
| 2 | Express-level | Drain: adds `Connection: close` once shutdown has begun | `configureHttpPlatform` |
| 3 | Express-level | Request timeout | `configureHttpPlatform` |
| 4 | Express-level | Compression (≥ 1024 bytes, skips `text/event-stream`) | `configureHttpPlatform` |
| 5 | Express-level | `express.json()` (`application/json` and `*+json`) and `express.urlencoded()`, with raw-body capture | `configureHttpPlatform` |
| 6 | Express-level | Body-parser error normalizer | `configureHttpPlatform` |
| 7 | Nest middleware | `TraceBindingMiddleware`: binds Tracing context, echoes the correlation header | `HttpModule.configure()` |
| 8 | Nest middleware | `RequestContextMiddleware`: binds `locale` / `clientVersion` | `HttpModule.configure()` |
| 9 | Nest middleware | `LoggerMiddleware`: binds the log context (it does not write a log line) | `HttpModule.configure()` |
| 10 | Nest middleware | Security's headers, Host validation and HTTPS enforcement (health probes are exempt from the HTTPS check) | `SecurityModule` |
| 11 | Guards | Security's default-deny `AuthGuard`, plus your route guards | Security / you |
| 12 | Interceptors | `LoggerAuthEnrichmentInterceptor`: backfills `userId` into the log context; API Infrastructure's `EnvelopeInterceptor` (health routes are exempt) | `APP_INTERCEPTOR` (global) |
| 13 | Pipes → handler | your domain code | you |

Two consequences worth memorizing:

- Everything registered with `app.use()` right after `NestFactory.create()` runs **before** every `configure()`-registered `NestMiddleware`. That is why the timeout wraps CORS/body-parsing too.
- Guards run **after** all middleware. At the time Logger's middleware runs, `req.user` does not exist yet; that is why `userId` is backfilled by an interceptor after guards.

## 4. Public API (what you may import)

Import **only** from the barrel (`../http` / `http/index.ts`). An ESLint boundary rule makes deep imports (e.g. `http/middleware/...`) a lint error, and `boundary.spec.ts` scans the sources too.

| Export | Kind | Who uses it |
|--------|------|-------------|
| `HttpModule` | Module | `AppModule` only |
| `configureHttpPlatform(app)` | Function | `main.ts` only |
| `installGracefulShutdown(app, opts)` | Function | `main.ts` only |
| `GracefulShutdownOptions`, `ShutdownLogger` | Types | `main.ts` |
| `isShuttingDown()` | Function | Any domain that should refuse new long-lived work (SSE, long polling) while draining |
| `getHttpMetricsSnapshot()`, `HttpMetricsSnapshot` | Function / type | Your metrics exporter (pull style, like Resilience's snapshot) |
| `getRequestContext()` | Function | Any domain code (plain, no DI) |
| `RequestContextService` / `REQUEST_CONTEXT_SERVICE` | Class / token | Any domain code (DI form) |
| `RequestContext` | Type | Anyone typing the context |
| `WebhookVerificationGuard`, `WebhookRejectionReason` | Abstract class / type | Webhook controllers (extend it) |
| `hmacSha256Hex`, `safeEqualHex`, `isTimestampWithinTolerance` | Functions | Webhook guards (constant-time compare, replay window) |
| `RequestWithRawBody` | Type | Webhook guards/handlers |
| `LoggerAuthEnrichmentInterceptor` | Class | Already global; rarely used directly |
| `READINESS_PROVIDER` | Token | The Health module |
| `ReadinessProvider`, `ReadinessResult`, `ReadinessStatus` | Types | The Health module |
| `HEALTH_ROUTE_METADATA` | Constant | Cross-module contract specs only |
| `HttpConfig` | Type | Anyone reading the `http` namespace |

Not exported on purpose (internal): `REQUEST_CONTEXT_STORE`, `runWithRequestContext`, `requestContextStore`, `createTimeoutMiddleware`, `createDrainMiddleware`, `applyBodyParsers`, `buildCorsOptions`, `normalizeBodyParserErrors`, `parseAcceptLanguage`, `sanitizeLocale`, `markDraining`, `ReadinessGate`, `HealthController`, and the three middleware classes. `boundary.spec.ts` fails if any of them leaks into `index.ts`.

## 5. Configuration (`http.*`)

The module registers its own namespace via `ConfigModule.forFeature('http', httpConfigSchema)`. Validation happens at boot; an invalid value fails startup.

| Key | Type | Default | Notes |
|-----|------|---------|-------|
| `http.cors.origins` | CSV of origins, or `*` | **none (required)** | Each item must be a bare origin: `scheme://host[:port]`, no path, no trailing slash, no default port. Anything else fails at boot |
| `http.cors.credentials` | boolean | `false` | `true` together with `*` is rejected at boot |
| `http.cors.maxAgeSeconds` | integer 0–86400 | `7200` | How long browsers cache a preflight |
| `http.bodyLimit` | string | `'1mb'` | Global, passed verbatim to Express |
| `http.urlencoded.extended` | boolean | `false` | `true` switches to the `qs` parser (nested form fields) |
| `http.urlencoded.parameterLimit` | integer 1–10000 | `100` | Max form fields per body |
| `http.rawBody.paths` | CSV of path prefixes | empty | Empty: every parsed body keeps `req.rawBody`. Set it (e.g. `/webhooks`) in production |
| `http.timeout.requestMs` | positive integer | `30000` | Whole-request budget |
| `http.correlationHeader` | string | `'x-correlation-id'` | Inbound and outbound header name |
| `http.clientVersionHeader` | string | `'x-client-version'` | Header read into `RequestContext.clientVersion` |
| `http.health.exposeDetails` | boolean | `false` | Return per-dependency `components` from the public `/health/ready` |
| `http.health.failWithoutProvider` | boolean | `false` | No `READINESS_PROVIDER` registered → 503 instead of `healthy` |
| `http.health.readinessCacheMs` | integer 0–60000 | `1000` | Readiness result cache; `0` disables |
| `http.health.readinessTimeoutMs` | integer 100–60000 | `3000` | Hard budget for one readiness evaluation |

Practical notes:

- **Use lowercase header names** in config. Node lowercases incoming header keys.
- `*` produces a literal `Access-Control-Allow-Origin: *`. A list is matched exactly against the request's `Origin`.
- Env-var names are owned by Config. By the repo's convention expect `HTTP__CORS__ORIGINS`, `HTTP__CORS__MAX_AGE_SECONDS`, `HTTP__BODY_LIMIT`, `HTTP__RAW_BODY__PATHS`, `HTTP__TIMEOUT__REQUEST_MS`, `HTTP__HEALTH__EXPOSE_DETAILS`. *Inferred. Confirm against Config.*
- `trust proxy` is **not** an `http.*` key. It comes from Security (`security.trustProxy`, default `false`; Security refuses `true` in production). HTTP reads it at boot.
- Header names and limits are read once at startup; they are not hot-reloadable.

If you need to read these in your own code:

```ts
const http = config.getNamespace<HttpConfig>('http');
```

## 6. Request context: `locale` and `clientVersion`

`RequestContext` is a deliberately tiny, HTTP-owned, request-scoped store:

```ts
interface RequestContext {
  locale?: string;
  clientVersion?: string;
}
```

There is **no `userId`** (identity belongs to Security) and **no `correlationId`** (that belongs to Tracing). Do not add either here.

### 6.1 Reading it

Two equivalent forms over the **same single store**:

```ts
// Plain form — fine anywhere, including deep domain logic
import { getRequestContext } from '../http';
const locale = getRequestContext()?.locale ?? 'en';

// DI form — preferred when you want easy testing
import { Inject, Injectable } from '@nestjs/common';
import { REQUEST_CONTEXT_SERVICE, type RequestContextService } from '../http';

@Injectable()
export class InvoiceService {
  constructor(@Inject(REQUEST_CONTEXT_SERVICE) private readonly rc: RequestContextService) {}
  currency() {
    return this.rc.getContext()?.locale?.startsWith('ar') ? 'EGP' : 'USD';
  }
}
```

Behavior to rely on:

- Returns `undefined` **outside** a bound request (cron jobs, queue consumers, startup code). Never assume it is defined; always use `?.` and a fallback.
- The object is **frozen**. You cannot mutate it; do not try.
- Concurrent requests never see each other's context (backed by `AsyncLocalStorage`).
- Never construct your own `AsyncLocalStorage` for request data. Do not duplicate this store.

### 6.2 How values are resolved

**`locale`** — priority order:

1. `?locale=` query parameter, if it is a valid tag (the first value when repeated). An empty, malformed or over-long value is ignored, so it no longer shadows `Accept-Language`.
2. `Accept-Language`, parsed per RFC 7231: highest `q` wins, `*` is ignored, **`q=0` means "not acceptable" and is skipped**, a malformed or out-of-range `q` degrades to `1`, and at most 32 ranges are inspected. The result must also be a valid tag.
3. Otherwise `locale` is absent.

**`clientVersion`** is the trimmed value of the configured header (`x-client-version` by default), kept only if it is at most 64 printable-ASCII characters. The format is not enforced (semver, build numbers and `ios/3.4.1 (build 551)` all pass).

Gotchas:

- Both values are untrusted client input, so anything malformed becomes `undefined`. Always use `?.` and a fallback.
- `locale` is a well-formed tag, not a *supported* one. Match it against your supported locales in your own i18n layer (there is no `supportedLocales` negotiation in this module).
- Don't read `Accept-Language` or `X-Client-Version` directly in controllers. Use the context so behavior stays consistent.

## 7. Correlation IDs and tracing

`TraceBindingMiddleware` runs first. It reads the configured correlation header, asks Tracing's `deriveContext()` to sanitize it or generate a fresh ID (never throws), binds Tracing's context for the rest of the request, and **echoes the ID on the response** via the same header — even if a later step throws.

For domain code:

- To get the correlation/trace IDs, use **Tracing's** own API (e.g. `getTraceContext()`), not HTTP.
- Clients can send their own ID via the header; invalid values are silently replaced.
- Do not set or overwrite the correlation header yourself.
- The header is listed in CORS `exposedHeaders`, so browser code can read it from cross-origin responses and show it to users for support.

## 8. Logging integration

- HTTP mounts Logger's `LoggerMiddleware` on `forRoutes('*')`. It binds the log context; it does not write a log line per request. **Do not apply it again** in your module.
- `LoggerAuthEnrichmentInterceptor` is registered globally. After guards run, it reads `req.user.id` (falling back to `req.user.sub`), stringifies it, and calls Logger's `enrichLogContext({ userId })`.
- **Contract for Security / your auth guard:** set `req.user` with either `id` or `sub`. If `req.user` is missing (public route), the interceptor is a no-op.
- Log lines emitted before guards will not carry `userId`; this is by design.
- For non-HTTP execution contexts (gateways, microservice handlers) the interceptor passes through untouched.

## 9. Body parsing, limits and errors

- `express.json()` (for `application/json` and `application/*+json`) and `express.urlencoded()` are applied app-wide with `http.bodyLimit`. Form bodies use the simple parser unless `http.urlencoded.extended=true`, capped at `http.urlencoded.parameterLimit` fields.
- **The raw body is captured** as `req.rawBody` (a `Buffer`, type `RequestWithRawBody`) for JSON and form bodies. With `http.rawBody.paths` empty it is kept for every parsed request, which holds up to `bodyLimit` bytes per in-flight request. In production set `http.rawBody.paths` to your webhook prefixes so only those requests keep it.
- Errors from body-parser become real Nest exceptions with fixed, client-safe messages (the original is kept as `cause` for the log):

| Situation | Result |
|-----------|--------|
| Body larger than `bodyLimit`, or too many form fields | `PayloadTooLargeException` → **413** |
| Malformed JSON | `BadRequestException` → **400**, message `Malformed request body` (the parser's own text is never echoed) |
| Unsupported charset / content encoding | `UnsupportedMediaTypeException` → **415** |
| Any other body-parser status | Passed through unchanged; Errors maps http-errors-style 4xx itself |
| Already an `HttpException` | Left untouched |

What this means for domains:

- There is **one global limit**, applied before authentication. This module has no per-route override. If one endpoint needs a bigger payload, raise the setting deliberately or design a dedicated upload path; never add a competing `json()` parser.
- Multipart/form-data and file uploads are **not** handled here.
- `rawBody` is `undefined` for other content types and, when `http.rawBody.paths` is set, for paths outside it.
- Domain code never handles parsing errors itself; they are normalized before your controller runs.

## 10. Request timeout

`http.timeout.requestMs` (default 30 s) bounds the **entire remaining lifetime** of a request, including CORS, body parsing and compression.

When it fires:

- Responds **503** with `{ "code": "SERVICE_UNAVAILABLE", "message": "Request exceeded <N>ms" }` (Errors' wire shape), plus `Retry-After: 1`, `Connection: close` and `Cache-Control: no-store`.
- Sets `req.timedOut = true`. The 503 is flushed first; the request and socket are destroyed only after the response finished (a 1 s backstop covers slow readers).
- Logs a warning (path only, never the query string) and increments `http_request_timeouts_total` (see `getHttpMetricsSnapshot()`). The **log line is throttled** (at most 20 per 10 s, then `suppressedSincePrevious` on the next line, same policy as Errors) so a stalled dependency cannot flood the log; the counter is never throttled.
- 503 (not 408/504) on purpose: it is retryable and transient, consistent with Errors' `ServiceUnavailableError`. An integration spec (`errors/integration/http-errors.integration.spec.ts`) compares this hand-written body with what Errors produces, so the two cannot drift.

Limits you must know:

- **Node cannot cancel running code.** The handler keeps executing (a slow DB query continues) after the client got the 503. A client that retries a 503'd write can therefore cause a duplicate, so writes must carry an idempotency key (the Idempotency module exists for this, if your app includes it).
- The body is written directly by the middleware, outside Nest's exception filter, in the same `{ code, message }` shape Errors uses.
- The timer is `unref`'d and cleared on `finish`/`close`; it never holds the process open.
- One global budget. There is no per-route override and no `AbortSignal` yet.

Pattern for long-running handlers:

```ts
@Post('export')
async export(@Req() req: Request & { timedOut?: boolean }) {
  for (const chunk of chunks) {
    if (req.timedOut) return;          // client already got a 503 — stop doing expensive work
    await this.process(chunk);
  }
}
```

If a use case legitimately takes longer than the budget, move it to a background job (return 202 and poll) instead of raising the global timeout.

## 11. Health endpoints

| Route | Meaning | Behavior |
|-------|---------|----------|
| `GET /health/live` | Is the process up? | Always `200 { "status": "ok" }`; depends on nothing and stays 200 while draining |
| `GET /health/ready` | Can this instance serve traffic? | `503` immediately once shutdown has begun. Otherwise the `READINESS_PROVIDER` result, through a cache/timeout gate: `200` if `healthy`, **otherwise `503`**. Body is `{ status }` only unless `http.health.exposeDetails=true`; always `Cache-Control: no-store` |

- Both routes carry two metadata keys for other modules' global machinery (`HEALTH_ROUTE_METADATA`): `security:isPublic` (the key Security's `@Public()` sets, so the default-deny `AuthGuard` lets probes through) and `api:skipEnvelope` (the key API Infrastructure's `@SkipEnvelope()` sets, so its global `EnvelopeInterceptor` never wraps the probe body in `{ data, meta }`). A cross-module spec (`errors/integration/http-contracts.integration.spec.ts`) pins both keys against the decorators that own them.
- ⚠️ **Today nothing in the project registers a `READINESS_PROVIDER`.** With no provider, `/health/ready` returns `healthy` without checking any dependency (fail-open). In production HTTP logs a warning at boot; set `http.health.failWithoutProvider=true` to answer 503 instead, and build the Health module.
- `degraded` also returns **503**. Only `healthy` is 200.
- The gate caches each result for `http.health.readinessCacheMs` (including failures), shares one in-flight evaluation between concurrent probes, and gives up after `http.health.readinessTimeoutMs`. A provider that hangs or throws becomes `unhealthy`; its error text is never returned.
- If you set a global route prefix, the probe URLs move with it.

### 11.1 Implementing readiness (Health module only)

```ts
import { Injectable } from '@nestjs/common';
import { READINESS_PROVIDER, type ReadinessProvider, type ReadinessResult } from '../http';

@Injectable()
export class HealthAggregator implements ReadinessProvider {
  async getReadiness(): Promise<ReadinessResult> {
    const db = await this.checkDb();
    return {
      status: db ? 'healthy' : 'unhealthy',
      components: { database: db ? 'up' : 'down' },
    };
  }
  private async checkDb() { /* ... */ return true; }
}

@Module({
  providers: [
    HealthAggregator,
    { provide: READINESS_PROVIDER, useExisting: HealthAggregator },
  ],
})
export class HealthModule {}
```

HTTP picks it up with zero changes (the controller injects it with `@Optional()`). Individual domain modules should **not** register their own `READINESS_PROVIDER`; only one aggregator should exist. Register your dependency checks with the Health module instead.

## 12. Webhooks — `WebhookVerificationGuard`

An abstract guard implementing the pattern; you supply the provider-specific signature logic.

What the base class does:

1. `resolveSecret(req)` returns the signing secret. Default: `security.webhookSigning.secret`. Override it for a per-provider or rotating secret. No secret → **503** and `onRejected(req, 'missing-secret')` (a deployment error, not a bad request).
2. Calls your abstract `verifySignature(req, secret, toleranceSeconds)` (tolerance from `security.webhookSigning.toleranceSeconds`, default 300).
3. `false` → **403** and `onRejected(req, 'invalid-signature')`. A verifier that throws fails closed (`false`, reason `verification-error`). Exceptions from `onRejected` are swallowed.

Rules:

- Verify against **`req.rawBody`**, never `JSON.stringify(req.body)`.
- If `rawBody` is `undefined`, return **`false`**. It exists only for JSON, `*+json` and form bodies, and, when `http.rawBody.paths` is set, only for paths under those prefixes. Put your webhook prefix there.
- Use the helpers: `hmacSha256Hex`, `safeEqualHex` (constant time, never throws) and `isTimestampWithinTolerance` (replay window). Never compare signatures with `===`.
- The `security.webhookSigning.*` namespace belongs to Security; its secret is optional until a webhook is actually used.
- Dedupe delivery ids with Security's `ReplayProtectionStore` inside your subclass (HTTP cannot import Security), and make handlers idempotent; providers retry.

Example (generic HMAC scheme with header `x-signature: t=<unix>,v1=<hex>`):

```ts
import { Injectable } from '@nestjs/common';
import {
  WebhookVerificationGuard, hmacSha256Hex, safeEqualHex, isTimestampWithinTolerance,
  type RequestWithRawBody, type WebhookRejectionReason,
} from '../http';

@Injectable()
export class PaymentsWebhookGuard extends WebhookVerificationGuard {
  protected verifySignature(req: RequestWithRawBody, secret: string, toleranceSeconds: number): boolean {
    const header = req.headers['x-signature'];
    if (!req.rawBody || typeof header !== 'string') return false;

    const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
    if (!isTimestampWithinTolerance(Number(parts.t), toleranceSeconds)) return false; // replay window

    const expected = hmacSha256Hex(secret, `${parts.t}.`, req.rawBody);
    return safeEqualHex(expected, parts.v1 ?? ''); // constant time
  }

  protected override onRejected(_req: RequestWithRawBody, reason: WebhookRejectionReason): void {
    // log / count it; a burst of 'invalid-signature' is an attack or a mis-rotated secret
  }
}

@Controller('webhooks/payments')
export class PaymentsWebhookController {
  @Post()
  @Public()                            // Security: no bearer token on webhooks
  @UseGuards(PaymentsWebhookGuard)
  handle(@Body() event: PaymentEventDto) { /* ... */ }
}
```

Notes:

- Add `PaymentsWebhookGuard` to your module's `providers`. If you override the constructor, pass `config` to `super(config)`.
- Webhook routes carry no bearer token, so mark them public with Security's `@Public()` **and** protect them with the signature guard.
- The sender must use `application/json`, a `*+json` type, or a form body, and the path must be under `http.rawBody.paths` if you set it.
- A webhook that must return a provider-specific acknowledgment body should also be `@SkipEnvelope()` (API Infrastructure).

## 13. Graceful shutdown

`installGracefulShutdown(app, { timeoutMs, drainDelayMs?, closeTimeoutMs?, pollMs?, signals?, logger? })` is the only shutdown entry point.

Sequence on SIGTERM/SIGINT (handled once; repeated signals are ignored):

1. **Mark draining.** `/health/ready` answers 503 and every response carries `Connection: close` from this instant.
2. **Wait `drainDelayMs`** (default 0) while still serving, so the load balancer notices the failing readiness probe and stops routing here.
3. **Close the listener:** `server.close()`, then poll every `pollMs` (default 25 ms) sweeping idle keep-alive sockets until the server is closed or `timeoutMs` elapses; then `closeAllConnections()`.
4. **`await app.close()`**: now business modules' `OnApplicationShutdown` hooks run, then Tracing, Logger and any other infrastructure modules in reverse order.
5. **Exit** with code 0, or **1** if any step threw. A hard deadline of `drainDelayMs + timeoutMs + closeTimeoutMs` force-exits with 1 if something hangs.

Guidance:

- Options: `timeoutMs` (required), `drainDelayMs`, `closeTimeoutMs` (default 10 000), `pollMs`, `signals`, `logger`, and the test hooks `onComplete(exitCode)` and `onForceExit(exitCode)`.
- Set `timeoutMs` **≥ `http.timeout.requestMs`** so in-flight requests can finish.
- In Kubernetes, make `terminationGracePeriodSeconds` larger than `drainDelayMs + timeoutMs + closeTimeoutMs` (60 for 5 + 30 + 10).
- Your domain's cleanup goes in a normal `OnApplicationShutdown` hook; by then HTTP traffic has stopped. Call `isShuttingDown()` to refuse new long-lived work earlier.
- The returned `shutdown` function is for tests only; application code never calls it.

## 14. CORS, proxy and compression details

- **CORS:** `app.enableCors()` is safe to call after `ConfigService` exists because Express mounts CORS effectively first. It exposes the correlation header and `Retry-After` to browser code, and caches preflights for `http.cors.maxAgeSeconds`. `allowedHeaders` is left unset so the `cors` package reflects the request's headers.
- **`trust proxy`:** set from `security.trustProxy` (default `false`). Behind a load balancer `req.ip` is the proxy's until you set it; HTTP warns at boot in production.
- **Compression:** gzip/brotli with a fixed 1024-byte threshold, skipping `text/event-stream`. Brotli needs `compression` ≥ 1.8. It costs CPU on this event loop; prefer compressing at the CDN/ingress when you have one.

## 15. Rules for domain authors

**Do**

- Import only from the barrel (`../http`).
- Use `getRequestContext()` / `REQUEST_CONTEXT_SERVICE` for `locale` and `clientVersion`, and match `locale` against your supported locales.
- Use Tracing's API for correlation/trace IDs, and Logger's API for logging.
- Throw errors using the Errors module's types; the pipeline maps them to responses.
- Respect `req.timedOut` in long loops, and give writes an idempotency key.
- Extend `WebhookVerificationGuard` for every webhook provider, verify `rawBody` with the signature helpers, and set `http.rawBody.paths` in production.
- Check `isShuttingDown()` before accepting new long-lived work.
- Put new readiness checks into the Health module.

**Don't**

- Don't import `HttpModule` again or any file under `http/` other than the barrel.
- Don't register your own CORS, body parsers, compression, timeout or `LoggerMiddleware`.
- Don't read locale/version/correlation headers directly in controllers.
- Don't add identity (`userId`) or tracing fields to `RequestContext`.
- Don't create another `AsyncLocalStorage` for request-scoped data.
- Don't call `app.enableShutdownHooks()` or add your own SIGTERM handlers.
- Don't register a second `READINESS_PROVIDER`.
- Don't compare signatures with `===`.
- Don't assume `getRequestContext()` is defined (background jobs, startup, tests).

**Extending the module** (a change to HTTP itself, not a domain): a new request-scoped field means editing `RequestContext` (port), `RequestContextMiddleware`, and adding tests. A new config knob means editing `http.schema.ts`. Keep the barrel minimal and never export internal tokens.

## 16. Testing patterns

**Testing domain code that reads the context.** `runWithRequestContext` is internal, so domain tests cannot bind a context through the barrel. Prefer the DI form and mock it:

```ts
const rc = { getContext: () => ({ locale: 'ar-EG', clientVersion: '2.1.0' }) };
const moduleRef = await Test.createTestingModule({
  providers: [InvoiceService, { provide: REQUEST_CONTEXT_SERVICE, useValue: rc }],
}).compile();
```

If you use the plain `getRequestContext()`, mock it with `jest.mock('../http', ...)`. Another reason to prefer the DI form in services.

**Patterns used by the module's own tests** (reuse them if you extend it):

- Real Express app or plain `node:http` server on port 0, with raw `http.request` / sockets, for body-parser, timeout and shutdown behavior (no mocks for the part under test).
- Fake `ExecutionContext` and `of({...})` as `CallHandler` for interceptors.
- Controllers and guards are built directly with `new` and plain fakes for config, logger and provider (see `health.controller.spec.ts`, `webhook-verification.guard.spec.ts`).
- Shutdown: pass `signals: []`, `onComplete`, `onForceExit` and a small `timeoutMs`; reset state with `resetShutdownStateForTests()` in `afterEach`.
- Logger integration: `ConfigModule.forRoot({ sources: [staticSource(env)], exitOnValidationFailure: false })` + `TracingModule.forRoot()` + `LoggerModule.forRoot({ transports: [fakeTransport] })`.
- `boundary.spec.ts` scans the sources for deep sibling imports, `process.env`, `console.*` and stray `Symbol()` tokens, each rule with a positive control.
- **Cross-module agreement is proven in `errors/integration/`, not in `http/`** (HTTP may not import Errors, Security or API Infrastructure): `http-errors.integration.spec.ts` boots a real Nest app with `configureHttpPlatform()` + the real `ErrorsModule` (body-parser 413/415/400, the timeout 503, the webhook guard's 503); `http-contracts.integration.spec.ts` pins the health routes' metadata keys against `@Public()` and `@SkipEnvelope()`.

## 17. Known gaps and dependencies on other modules

| Item | Status | What happens today |
|------|--------|--------------------|
| Health aggregation | **Not built:** nothing registers `READINESS_PROVIDER` | `/health/ready` reports `healthy` without checking dependencies (warns in production; `failWithoutProvider` fails closed) |
| Load shedding, slow-client hardening | Resilience (if included) | Not HTTP's job; call `configureResiliencePlatform(app)` first |
| Security headers, Host validation, HTTPS enforcement | Security | Not HTTP's job |
| `security.trustProxy` | Security (default `false`) | HTTP reads it; warns in production if off |
| `security.webhookSigning.*` | Security (secret optional) | Missing secret → 503 from the webhook guard |
| `@Public()` / `AuthGuard` | Security (`security:isPublic`) | Health routes already carry the key; pinned by a contract test |
| `@SkipEnvelope()` / `EnvelopeInterceptor` | API Infrastructure (`api:skipEnvelope`) | Health routes already carry the key; pinned by a contract test |
| `req.user` shape | Security | The interceptor reads `id` or `sub` defensively |
| `clientVersionHeader` | Configurable here (E-H2) | Name set in `http.clientVersionHeader` |
| Fastify | Express only (E-H4) | Replace `platform.adapter.ts` if needed |
| Per-route timeout/body limit, `AbortSignal`, `traceparent`, request-duration metrics, an end-to-end boot test of `HttpModule` | Not built anywhere | Open items |

The `SPEC-ERRATA.md` file referenced in the source comments was not part of the zip.

## 18. Cheat sheet — "I need to…"

| I need to… | Do this |
|------------|---------|
| Know the caller's language | `getRequestContext()?.locale` (valid tag or `undefined`; match it to your supported locales) |
| Know the client app version | `getRequestContext()?.clientVersion` |
| Get the correlation ID | Tracing's `getTraceContext()` |
| Have `userId` in my logs | Make your auth guard set `req.user.id` (or `sub`) |
| Accept a signed webhook | Extend `WebhookVerificationGuard`, verify `req.rawBody` with the helpers, `@Public()` + `@UseGuards`, set `http.rawBody.paths` |
| Use a different secret per provider | Override `resolveSecret()` |
| Allow bigger request bodies | Change `http.bodyLimit` (global, no per-route override) |
| Allow another web origin | Add a bare origin to `http.cors.origins` (no `*` when `credentials=true`) |
| Stop work after the timeout | Check `req.timedOut`; move long work to a background job |
| Add a readiness check | Register it with the Health module's `READINESS_PROVIDER` |
| See dependency details in `/health/ready` | `http.health.exposeDetails=true` (only on a non-public route) |
| Run cleanup on shutdown | `OnApplicationShutdown` in your module; HTTP is already drained |
| Change shutdown timing | `installGracefulShutdown(app, { timeoutMs, drainDelayMs, closeTimeoutMs })` |
| Refuse new SSE/long-poll while draining | `isShuttingDown()` |
| Export HTTP metrics | `getHttpMetricsSnapshot()` |
