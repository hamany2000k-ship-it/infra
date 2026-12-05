/**
 * http/index.ts — the ONLY public surface of the HTTP module (§15), mirroring
 * every other module's own barrel. Everything else (the timeout middleware's
 * internals, the CORS/body-parser factories, the concrete Express wiring) is
 * unreachable from outside `http/`, enforced by the same ESLint boundary rule
 * every other module uses.
 */
export { HttpModule } from './http.module.js';
export { REQUEST_CONTEXT_SERVICE, READINESS_PROVIDER } from './http.tokens.js'; // NOT the internal ones (§15)

export type { RequestContext } from './context/request-context.port.js';
export { getRequestContext } from './context/request-context.store.js'; // §9's plain, no-DI form
export { RequestContextService } from './context/request-context.service.js';

export type {
  ReadinessProvider,
  ReadinessResult,
  ReadinessStatus,
} from './health/readiness-provider.port.js';
export { HEALTH_ROUTE_METADATA } from './health/health.metadata.js'; // pinned against Security / API Infrastructure by errors/integration/http-contracts.integration.spec.ts

export { WebhookVerificationGuard } from './webhook/webhook-verification.guard.js';
export type { WebhookRejectionReason } from './webhook/webhook-verification.guard.js';
export {
  hmacSha256Hex,
  safeEqualHex,
  isTimestampWithinTolerance,
} from './webhook/webhook-signature.util.js';
export type { RequestWithRawBody } from './middleware/body-parser.config.js';

export { LoggerAuthEnrichmentInterceptor } from './interceptors/logger-auth-enrichment.interceptor.js';

export { configureHttpPlatform } from './bootstrap/platform.adapter.js';
export {
  installGracefulShutdown,
  registerDrainHook,
} from './shutdown/http-shutdown.hook.js'; // `registerDrainHook`: a module that owns long-lived connections (Realtime) closes them its own way, before the listener closes (§12 step 3)
export type {
  DrainHook,
  GracefulShutdownOptions,
  ShutdownLogger,
} from './shutdown/http-shutdown.hook.js';
export { isShuttingDown } from './shutdown/shutdown-state.js'; // §12 — domains may refuse new long-lived work (SSE, long-poll) while draining

export { getHttpMetricsSnapshot } from './observation/http.observation.js'; // pull-style metrics, same convention as Resilience's
export type { HttpMetricsSnapshot } from './observation/http.observation.js';

export type { HttpConfig } from './config/http.schema.js';
