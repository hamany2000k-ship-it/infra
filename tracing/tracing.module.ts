/**
 * TracingModule — DI wiring + OnApplicationShutdown hook (§15.2). Does NOT
 * start the SDK and does NOT import tracing.bootstrap.ts: by the time Nest's
 * module graph is constructed the SDK is already running, because main.ts
 * imported the bootstrap as its literal first line (§15.1). This module reads
 * the result through tracing.state.ts, so importing `tracing/` has no side
 * effect.
 */
import {
  Inject,
  Module,
  type DynamicModule,
  type BeforeApplicationShutdown,
  type MiddlewareConsumer,
  type NestModule,
  type Provider,
  RequestMethod,
} from '@nestjs/common';
import { getTraceContext, runWithContext } from './tracing.context.js';
import {
  deriveContext,
  injectContext,
  runAsBoundary,
  startSpan,
} from './tracing.propagation.js';
import { TracingHttpMiddleware } from './tracing.http.js';
import { shutdownTracing } from './tracing.shutdown.js';
import {
  tracingObservation,
  tracingRuntime,
  type ShutdownableSdk,
} from './tracing.state.js';
import { TRACING_OTEL_SDK, TRACING_SERVICE } from './tracing.tokens.js';
import type {
  TraceCarrier,
  TraceContext,
  TracingHealth,
  TracingMetricsSnapshot,
  TracingService,
} from './tracing.port.js';

/**
 * The DI-injectable TracingService — not a second implementation (§4.2): every
 * method here delegates straight to the same plain functions/singleton state
 * the module's plain-function exports use, so the two forms can never drift.
 * Exists for the normal reasons DI exists elsewhere (constructor visibility,
 * mockability in a unit test without touching the real ALS/OTel state).
 */
class TracingServiceImpl implements TracingService {
  getTraceContext(): TraceContext | undefined {
    return getTraceContext();
  }
  runWithContext<T>(ctx: TraceContext, fn: () => T): T {
    return runWithContext(ctx, fn);
  }
  deriveContext(
    carrier?: Partial<TraceCarrier>,
    currentMessageId?: string,
  ): TraceContext {
    return deriveContext(carrier, currentMessageId);
  }
  runAsBoundary<T>(
    spanName: string,
    carrier: Partial<TraceCarrier> | undefined,
    currentMessageId: string | undefined,
    fn: () => T,
  ): T {
    return runAsBoundary(spanName, carrier, currentMessageId, fn);
  }
  injectContext(): TraceCarrier {
    return injectContext();
  }
  startSpan<T>(name: string, fn: () => T): T {
    return startSpan(name, fn);
  }
  getHealth(): TracingHealth {
    return tracingObservation.getHealth();
  }
  getMetricsSnapshot(): TracingMetricsSnapshot {
    return tracingObservation.getMetricsSnapshot();
  }
}

@Module({})
export class TracingModule implements BeforeApplicationShutdown, NestModule {
  constructor(
    @Inject(TRACING_OTEL_SDK) private readonly sdk: ShutdownableSdk | undefined,
  ) {}

  /**
   * §15.2 step 2 of the three-step shutdown order — expressed through Nest's LIFECYCLE PHASES, not
   * through module import order. Nest runs every module's `onModuleDestroy`, THEN every module's
   * `beforeApplicationShutdown`, THEN every module's `onApplicationShutdown` ("in that order",
   * each phase settling before the next), and this is documented behaviour. So:
   *
   *   1. business modules stop their work in `onModuleDestroy` (they may still log and trace);
   *   2. Tracing flushes here, in `beforeApplicationShutdown` — after (1), before (3);
   *   3. Logger flushes and closes its transports LAST, in `onApplicationShutdown`, so everything
   *      Tracing logged while flushing still reaches a transport.
   *
   * Nothing depends on where `TracingModule`/`LoggerModule` sit in AppModule's imports (module
   * order inside one phase is an implementation detail). A module that does its own cleanup in
   * `onApplicationShutdown` and wants to keep logging must do it in `onModuleDestroy` instead.
   *
   * The flush is BOUNDED (TRACING_SHUTDOWN_TIMEOUT_MS, default 5 s): with the collector down,
   * `sdk.shutdown()` would otherwise wait out the export timeout, overrun the orchestrator's
   * grace period and starve the Logger of its final flush. A rejected or timed-out flush never
   * throws (§10), and it is idempotent (see tracing.shutdown.ts).
   */
  async beforeApplicationShutdown(): Promise<void> {
    await shutdownTracing(this.sdk);
  }

  /**
   * Establishes the request's trace context (`correlationId`, `traceId`, `spanId`) for every
   * HTTP request, so Logger lines and error reports carry it without any HTTP-module wiring.
   * Express 5 / path-to-regexp 8 wildcard syntax: `{*splat}` also matches the root path.
   */
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(TracingHttpMiddleware)
      .forRoutes({ path: '{*splat}', method: RequestMethod.ALL });
  }

  static forRoot(): DynamicModule {
    const providers: Provider[] = [
      { provide: TRACING_OTEL_SDK, useFactory: () => tracingRuntime.sdk },
      { provide: TRACING_SERVICE, useFactory: () => new TracingServiceImpl() },
    ];
    return {
      module: TracingModule,
      global: true,
      providers,
      exports: [TRACING_SERVICE],
    };
  }
}
