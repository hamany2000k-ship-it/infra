/**
 * `HttpModule` — HTTP spec §3, §15, §16. `@Global()`, matching every other module's own pattern: `RequestContextService` and the
 * `READINESS_PROVIDER` extension point both need to be reachable without every consumer re-importing this module.
 *
 * `configure()` wires ONE `NestMiddleware`: `RequestContextMiddleware` (locale, client version — §9). The rest of §3's numbered
 * chain is not HTTP's to wire here:
 *   - correlation/trace binding: Layer 0's `TracingModule` applies `TracingHttpMiddleware` itself, and HTTP additionally binds the id
 *     EARLY, in a raw middleware ahead of the body parsers (`middleware/context-binding.middleware.ts`, installed by
 *     `configureHttpPlatform()`), so requests rejected before routing carry it too;
 *   - request log context and the access log: `LoggerModule` applies `LoggerMiddleware` + `AccessLogMiddleware` itself.
 * Applying either again here (the original design, written before Layer 0 existed) opened a second log context and re-derived the
 * correlation id for every request.
 *
 * `LoggerAuthEnrichmentInterceptor` (§3 step 6a, §13) is registered globally via `APP_INTERCEPTOR` — it is a FIXED part of the
 * numbered pipeline, not an opt-in a project must remember to wire, and it is a safe no-op wherever `req.user` doesn't exist yet
 * (no Security built).
 *
 * Import order does NOT matter. (An earlier note required importing `HttpModule` before `TracingModule`/`LoggerModule` so the drain
 * ran first. The drain is not a module hook: `installGracefulShutdown()` owns the signal, drains, and only THEN calls `app.close()`,
 * which runs every module's hooks by lifecycle phase — pinned by `http.module.integration.spec.ts`.)
 *
 * The route pattern is Express 5 / path-to-regexp 8 syntax: `{*splat}` also matches the root path. (`forRoutes('*')` only worked
 * through Nest's auto-conversion, with a boot warning.)
 */
import { APP_INTERCEPTOR } from '@nestjs/core';
import {
  Global,
  Module,
  RequestMethod,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { ConfigModule } from '../config/index.js';
import { httpConfigSchema } from './config/http.schema.js';
import { RequestContextMiddleware } from './middleware/request-context.middleware.js';
import { LoggerAuthEnrichmentInterceptor } from './interceptors/logger-auth-enrichment.interceptor.js';
import { RequestContextService } from './context/request-context.service.js';
import { requestContextStore } from './context/request-context.store.js';
import { HealthController } from './health/health.controller.js';
import {
  REQUEST_CONTEXT_SERVICE,
  REQUEST_CONTEXT_STORE,
} from './http.tokens.js';

@Global()
@Module({
  imports: [ConfigModule.forFeature('http', httpConfigSchema)],
  controllers: [HealthController],
  providers: [
    { provide: REQUEST_CONTEXT_STORE, useValue: requestContextStore },
    RequestContextService,
    { provide: REQUEST_CONTEXT_SERVICE, useExisting: RequestContextService },
    { provide: APP_INTERCEPTOR, useClass: LoggerAuthEnrichmentInterceptor },
  ],
  exports: [REQUEST_CONTEXT_SERVICE],
})
export class HttpModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(RequestContextMiddleware)
      .forRoutes({ path: '{*splat}', method: RequestMethod.ALL });
  }
}
