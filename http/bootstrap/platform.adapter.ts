/**
 * Platform bootstrap — HTTP spec §4-§7. One function `main.ts` calls once, right after `NestFactory.create()` returns and before
 * `app.listen()`. Targets Express concretely (`@nestjs/platform-express`) — a project on Fastify swaps this one file (see
 * SPEC-ERRATA.md E-H4).
 *
 * main.ts order (see also Resilience's `configureResiliencePlatform`):
 *   configureResiliencePlatform(app);   // load shedding FIRST (before body parsing) + slow-client hardening before listen
 *   configureHttpPlatform(app);
 *   installGracefulShutdown(app, {...}); // instead of app.enableShutdownHooks()
 *   await app.listen(port);
 *
 * What it installs, in order: CORS (Nest hoists it) → early correlation binding → drain header → request timeout → compression →
 * body parsers (+ their error normalizer). Every `app.use()` here runs BEFORE any Nest middleware, which is why the correlation id
 * is bound first: a request rejected by anything below must still carry it.
 *
 * ── Call-order rationale, verified empirically against this exact NestJS/Express combination ──────────────────────────────
 * `app.enableCors()` mounts CORS at a special, always-effectively-first position in the underlying Express router, REGARDLESS of
 * when it's called relative to other `app.use()` registrations. This is what makes it safe to call `enableCors()` here, AFTER
 * `ConfigService` already exists. Every subsequent `app.use()` call here (drain header, timeout, compression, body parsers) runs
 * in plain registration order, and ALL of them run before any `configure()`-registered `NestMiddleware` (`TraceBindingMiddleware`
 * and later). The timeout is registered before compression and the parsers so it bounds their time too (§7.2).
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import { CONFIG_SERVICE, type ConfigService } from '../../config/index.js';
import { LOGGER_SERVICE, type ILogger } from '../../logger/index.js';
import { buildCorsOptions } from '../config/cors.config.js';
import type { HttpConfig } from '../config/http.schema.js';
import { applyBodyParsers } from '../middleware/body-parser.config.js';
import { createContextBindingMiddleware } from '../middleware/context-binding.middleware.js';
import { createDrainMiddleware } from '../middleware/drain.middleware.js';
import { createTimeoutMiddleware } from '../middleware/timeout.middleware.js';
import {
  recordObserverFailure,
  recordRequestTimeout,
} from '../observation/http.observation.js';
import { pathOnly } from '../util/headers.util.js';
import { createLogThrottle } from '../util/log-throttle.js';

/** §7.1 — gzip/brotli via the `compression` package's own standard `Accept-Encoding` negotiation; NOT independently configurable
 *  beyond this fixed, sensible threshold (§7.1's own explicit constraint). Brotli needs `compression` ≥ 1.8; older versions only
 *  negotiate gzip/deflate. Prefer terminating compression at the CDN/ingress when one exists — it costs CPU on this event loop. */
const COMPRESSION_THRESHOLD_BYTES = 1024;

/** Same policy as Errors' WARN channel (F-03): at most 20 lines per 10 s window, then a `suppressedSincePrevious` count. */
const TIMEOUT_LOG_MAX_PER_WINDOW = 20;
const TIMEOUT_LOG_WINDOW_MS = 10_000;

function resolveLogger(app: NestExpressApplication): ILogger | undefined {
  try {
    return app.get<ILogger>(LOGGER_SERVICE, { strict: false });
  } catch {
    return undefined; // Logger not part of this app (tests, tools) — HTTP still configures itself
  }
}

/** Hop counts above this are almost certainly a mistake (a request does not cross that many trusted proxies). */
const MAX_REASONABLE_TRUST_PROXY_HOPS = 5;

export interface TrustProxyVerdict {
  /** The value to hand to Express. */
  readonly value: string | number | boolean;
  /** A warning to log, when the value is allowed but suspicious. */
  readonly warning?: string;
}

/**
 * `trust proxy` decides which `X-Forwarded-For` entries are believed, and therefore what `req.ip` is — the key of rate limiting, IP
 * allow-lists and audit logs. A value that trusts too much lets any client choose its own IP; one that trusts too little makes every
 * client look like the proxy. So (principle 7 — fail fast):
 *   - `true` / `'true'` / `'*'` — "trust every hop" — THROWS in production: `X-Forwarded-For: 1.2.3.4` from the open internet is then
 *     believed. Use the real hop count or the proxies' CIDRs. (Elsewhere it only warns: local setups legitimately do this.)
 *   - a hop count that is not a non-negative integer THROWS; one above {@link MAX_REASONABLE_TRUST_PROXY_HOPS} warns.
 *   - `false` in production warns (behind an ingress every client shares the ingress IP), as before.
 */
export function evaluateTrustProxy(
  raw: unknown,
  production: boolean,
): TrustProxyVerdict {
  const value =
    typeof raw === 'string' && /^(?:true|false)$/i.test(raw.trim())
      ? raw.trim().toLowerCase() === 'true'
      : raw;
  if (value === true || value === '*') {
    if (production)
      throw new Error(
        'security.trustProxy=true trusts every X-Forwarded-For hop: any client can choose its own IP. Set the real hop count (e.g. 1) or the proxy CIDRs.',
      );
    return {
      value: true,
      warning:
        'Express "trust proxy" is TRUE: every X-Forwarded-For hop is believed. Do not deploy this to production.',
    };
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0)
      throw new Error(
        `security.trustProxy must be a non-negative integer hop count, got ${String(value)}`,
      );
    if (value > MAX_REASONABLE_TRUST_PROXY_HOPS) {
      return {
        value,
        warning: `Express "trust proxy" trusts ${value} hops — more than ${MAX_REASONABLE_TRUST_PROXY_HOPS} is almost always a mistake and lets a client forge its IP past the real proxies.`,
      };
    }
    return { value };
  }
  if (value === false || value === undefined) {
    return production
      ? {
          value: false,
          warning:
            'Express "trust proxy" is OFF in production (security.trustProxy=false). Behind a load balancer/ingress every client then ' +
            "appears with the proxy's IP — rate limiting, IP filters and audit logs all key on it. Set SECURITY__TRUST_PROXY to the real " +
            'hop count or proxy CIDRs; ignore this only if clients connect to this process directly.',
        }
      : { value: false };
  }
  if (typeof value === 'string') return { value }; // 'loopback', a CIDR list, … — Express validates the syntax itself
  throw new Error(
    `security.trustProxy must be a boolean, a hop count or a string of proxy addresses, got ${typeof value}`,
  );
}

export function configureHttpPlatform(app: NestExpressApplication): void {
  const config = app.get<ConfigService>(CONFIG_SERVICE);
  const http = config.getNamespace<HttpConfig>('http');
  const logger = resolveLogger(app);

  app.enableCors(buildCorsOptions(http)); // §5 — see this file's own header on call-order safety
  app.disable('x-powered-by'); // advertises the framework to every scanner; nothing else in the project does this

  // §4 — `security.trustProxy` belongs to Security's own namespace (default false). Read defensively: HTTP needs this AT BOOT
  // regardless of whether Security is part of the app.
  const trust = evaluateTrustProxy(
    config.has('security.trustProxy')
      ? config.get<unknown>('security.trustProxy')
      : false,
    config.isProduction(),
  );
  app.set('trust proxy', trust.value);
  if (trust.warning !== undefined) logger?.warn(trust.warning);

  const timeoutLogThrottle = createLogThrottle({
    maxPerWindow: TIMEOUT_LOG_MAX_PER_WINDOW,
    windowMs: TIMEOUT_LOG_WINDOW_MS,
  });

  app.use(createContextBindingMiddleware()); // §8 — FIRST: whatever rejects the request below, it still carries a correlation id
  app.use(createDrainMiddleware()); // §12 — `Connection: close` once shutdown has begun
  app.use(
    createTimeoutMiddleware(http.timeout.requestMs, {
      streamPaths: http.timeout.streamPaths,
      streamMaxMs: http.timeout.streamMaxMs,
      onObserverFailure: recordObserverFailure,
      onTimeout: ({ method, url, timeoutMs, phase, stream }) => {
        recordRequestTimeout(phase === 'after-headers'); // the counter is never throttled; only the log line is (a stalled dependency times out EVERY request at once)
        const decision = timeoutLogThrottle.next();
        if (!decision.allow) return;
        logger?.warn('HTTP request timed out', {
          method,
          path: pathOnly(url),
          timeoutMs,
          phase,
          ...(stream && { stream }),
          ...(decision.suppressedSincePrevious > 0 && {
            suppressedSincePrevious: decision.suppressedSincePrevious,
          }),
        });
      },
    }),
  ); // §7.2 — first of the body-handling stack, so it bounds everything below too
  app.use(
    compression({
      threshold: COMPRESSION_THRESHOLD_BYTES,
      // `text/event-stream` counts as compressible text; compressing it buffers events until the buffer fills, i.e. SSE stalls.
      filter: (req, res) => {
        const type = res.getHeader('Content-Type');
        if (
          typeof type === 'string' &&
          type.toLowerCase().startsWith('text/event-stream')
        )
          return false;
        return compression.filter(req, res);
      },
    }),
  ); // §7.1
  applyBodyParsers(app.getHttpAdapter().getInstance(), {
    limit: http.bodyLimit,
    urlencodedExtended: http.urlencoded.extended,
    parameterLimit: http.urlencoded.parameterLimit,
    rawBodyPaths: http.rawBody.paths,
  }); // §6
}
