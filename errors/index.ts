/**
 * errors/index.ts — the ONLY public surface of the Errors module (§17),
 * mirroring config/index.ts's, tracing/index.ts's, and logger/index.ts's own
 * role. Everything else (the mapper's internal helpers, the status-fallback
 * table, the metrics collector's internals) is unreachable from outside
 * `errors/`, enforced by the same ESLint boundary rule every other module uses.
 */
export {
  AppError,
  DomainError,
  InfrastructureError,
  NotFoundError,
  ConflictError,
  GoneError,
  PreconditionFailedError,
  ValidationError,
  UnprocessableEntityError,
  UnauthorizedError,
  ForbiddenError,
  RateLimitedError,
  ServiceUnavailableError,
  TimeoutError,
  BadGatewayError,
} from './domain/app-error.js';
export type { ErrorCategory, FieldError } from './domain/app-error.js';
export type { ErrorResponseBody } from './domain/error-response.port.js';
export type { ErrorMapper, MappedError } from './mapping/error-mapper.port.js';
export type {
  ErrorsMetricsCollector,
  ErrorsMetricsSnapshot,
} from './metrics/errors.metrics.js';
export { ERROR_MAPPER, ERRORS_METRICS_COLLECTOR } from './errors.tokens.js'; // see errors.tokens.ts (SPEC-ERRATA E-E1)
export { ErrorsModule } from './errors.module.js';
export { GlobalExceptionFilter, WsExceptionFilter } from './nest/index.js';
