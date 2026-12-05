/**
 * logger/index.ts — the ONLY public surface of the Logger module (§37),
 * mirroring config/index.ts's and tracing/index.ts's own role. Everything else
 * (the redactor, sampler, entry-builder, transport dispatcher, the concrete
 * Console transport, the internal tokens) is unreachable from outside
 * `logger/`, enforced by the same ESLint boundary rule Config and Tracing use.
 */
export { LoggerModule } from './logger.module.js';
export { LOGGER_RUNTIME, LOGGER_SERVICE } from './logger.tokens.js'; // NOT the internal ones (§37)
export type {
  AccessLogOptions,
  HealthStatus,
  ILogger,
  LogContext,
  LogDropReason,
  LogEntry,
  LogLevel,
  LogMetadata,
  LogMetadataInput,
  LoggerContext,
  LoggerExtraTransport,
  LoggerHealth,
  LoggerMetricsSnapshot,
  LoggerModuleOptions,
  LoggerRuntime,
  SerializedError,
} from './logger.port.js';
export { LOG_LEVEL_ORDER, isLogLevel } from './logger.port.js';

// §8 — the one context function this module exports outward (never the ALS store itself).
export { enrichLogContext } from './context/log-context.store.js';

// §16 — the sanctioned way to bypass sampling for one call (never the raw LOG_FORCE symbol).
export { forceLog } from './sampling/log-sampler.js';

// §18 — the contract a project implements to add its own transport (File/HTTP/Sentry, §42).
export type {
  LogTransport,
  TransportHealth,
} from './transports/transport.interface.js';

// §31 — `LoggerModule` applies `LoggerMiddleware` (request LogContext) and `AccessLogMiddleware`
// (one line per request, at response finish) itself; they are exported only for hosts that
// compose their own middleware chain. The auth-enrichment interceptor is HTTP-owned and calls
// enrichLogContext() itself.
export { LoggerMiddleware } from './nest/logger.middleware.js';
export { AccessLogMiddleware } from './nest/access-log.middleware.js';

// §29 — the ONLY way to hand the logger to Nest: `app.useLogger(toNestLogger(logger))`.
export { toNestLogger } from './nest/nest-logger.adapter.js';

// §32 — decorators.
export { InjectLogger } from './decorators/inject-logger.decorator.js';
export { LogMethod } from './decorators/log-method.decorator.js';
export type { LogMethodOptions } from './decorators/log-method.decorator.js';

// §27, §28 — usable before/without the DI graph.
export { BootstrapLogger } from './bootstrap/bootstrap-logger.js';
export type { BootstrapLoggerOptions } from './bootstrap/bootstrap-logger.js';
export { emergencyLog } from './bootstrap/emergency-logger.js';

// §13-equivalent testing utility — matches config/index.ts's staticSource and
// tracing/index.ts's withTraceContext for exactly the same reason.
export { withLogContext } from './testing/with-log-context.js';
