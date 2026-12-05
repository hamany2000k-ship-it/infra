/**
 * `HealthController` — HTTP spec §11. Routes only; aggregation lives in the Health module (§16's own file comment).
 *
 * Routes — the architecture's names (`/health/liveness`, `/health/readiness`, architecture §23) AND the short forms this module
 * originally served (`/health/live`, `/health/ready`): a probe manifest written from either document works. Both are public and
 * unwrapped (see the metadata below).
 *
 * `/health/liveness`: "is the process itself running at all", answered unconditionally and immediately, never dependent on
 * any other module and NOT affected by draining (a draining pod is alive; restarting it would only cut its in-flight requests).
 *
 * `/health/readiness`: "can this instance actually serve traffic":
 *   1. `503 {status:'unhealthy'}` as soon as graceful shutdown begins (§12) — the first thing a rolling deploy needs;
 *   2. otherwise whatever the registered `READINESS_PROVIDER` reports, through a `ReadinessGate` (cache + single-flight + timeout +
 *      no pile-up); `healthy` → 200, `degraded` → 200 (an optional dependency is down — see `ReadinessStatus`), `unhealthy` → 503;
 *   3. NO provider registered → decided by `http.health.failWithoutProvider`; UNSET it is FAIL-CLOSED in production (503: an instance
 *      that checks nothing must not be reported ready) and fail-open elsewhere (HTTP works standalone in development — SPEC-ERRATA
 *      E-H1). Until the Health module provides a `READINESS_PROVIDER`, a production deployment must say so explicitly
 *      (`HTTP__HEALTH__FAIL_WITHOUT_PROVIDER=false`) — a visible decision instead of a silent default.
 *
 * The probe is unauthenticated, so by default the body is just `{ status }`. Per-dependency `components` (names, states) are
 * returned only with `http.health.exposeDetails=true` — enable it only where the route is not reachable from the internet.
 */
import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Optional,
  Res,
  SetMetadata,
  type OnModuleInit,
} from '@nestjs/common';
import type { Response } from 'express';
import { CONFIG_SERVICE, type ConfigService } from '../../config/index.js';
import { LOGGER_SERVICE, type ILogger } from '../../logger/index.js';
import type { HttpConfig } from '../config/http.schema.js';
import { READINESS_PROVIDER } from '../http.tokens.js';
import { HEALTH_ROUTE_METADATA } from './health.metadata.js';
import { isShuttingDown } from '../shutdown/shutdown-state.js';
import { ReadinessGate } from './readiness-gate.js';
import type {
  ReadinessProvider,
  ReadinessResult,
} from './readiness-provider.port.js';

const NO_PROVIDER_RESULT: ReadinessResult = {
  status: 'healthy',
  components: {},
};
const UNHEALTHY: ReadinessResult = { status: 'unhealthy' };

/** A probe is ready for `healthy` AND `degraded`; only `unhealthy` takes the instance out of rotation. */
const isReady = (status: ReadinessResult['status']): boolean =>
  status !== 'unhealthy';

/**
 * Marked public for Security's global `AuthGuard` (Security spec §5.1: default-deny, opt out with `@Public()`). HTTP cannot import
 * Security (Layer 1 sibling), so it sets the same plain metadata key `@Public()` sets (`IS_PUBLIC_KEY` = 'security:isPublic') — an
 * orchestrator's probe carries no bearer token, and a 401 here would restart every healthy pod. The same applies to API
 * Infrastructure's global `EnvelopeInterceptor`: the keys live in `health.metadata.ts` and are pinned against the owning decorators by
 * `errors/integration/http-contracts.integration.spec.ts`, so a rename on either side fails CI instead of production.
 */
@SetMetadata(HEALTH_ROUTE_METADATA.public, true)
@SetMetadata(HEALTH_ROUTE_METADATA.skipEnvelope, true) // API Infrastructure §4.5: the probe body IS the contract — never wrapped in `{ data, meta }`
@Controller('health')
export class HealthController implements OnModuleInit {
  private readonly settings: HttpConfig['health'];
  private readonly gate: ReadinessGate | undefined;
  /** `http.health.failWithoutProvider`, or — when unset — "closed in production". */
  private readonly failClosedWithoutProvider: boolean;

  constructor(
    @Inject(CONFIG_SERVICE) private readonly config: ConfigService,
    @Inject(LOGGER_SERVICE) private readonly logger: ILogger,
    @Optional()
    @Inject(READINESS_PROVIDER)
    private readonly readiness?: ReadinessProvider,
  ) {
    this.settings = config.getNamespace<HttpConfig>('http').health;
    this.failClosedWithoutProvider =
      this.settings.failWithoutProvider ?? config.isProduction();
    this.gate =
      readiness === undefined
        ? undefined
        : new ReadinessGate(readiness, {
            cacheMs: this.settings.readinessCacheMs,
            timeoutMs: this.settings.readinessTimeoutMs,
          });
  }

  onModuleInit(): void {
    if (this.readiness !== undefined) return;
    if (this.failClosedWithoutProvider) {
      if (
        this.config.isProduction() ||
        this.settings.failWithoutProvider === true
      ) {
        this.logger.warn(
          'No READINESS_PROVIDER is registered: /health/readiness answers 503 until one is (fail-closed — an instance that checks no ' +
            'dependency must not be reported ready). To accept readiness without dependency checks, set ' +
            'HTTP__HEALTH__FAIL_WITHOUT_PROVIDER=false explicitly.',
        );
      }
    } else if (this.config.isProduction()) {
      this.logger.warn(
        'No READINESS_PROVIDER is registered and http.health.failWithoutProvider=false: /health/readiness reports "healthy" without ' +
          'checking any dependency (fail-open). A dead database will not take this instance out of rotation.',
      );
    }
  }

  @Get(['live', 'liveness'])
  @HttpCode(200)
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get(['ready', 'readiness'])
  async ready(@Res() res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (isShuttingDown()) {
      res.status(503).json({ status: 'unhealthy' });
      return;
    }
    const result = await this.evaluate();
    const body = this.settings.exposeDetails
      ? result
      : { status: result.status };
    res.status(isReady(result.status) ? 200 : 503).json(body);
  }

  private async evaluate(): Promise<ReadinessResult> {
    if (this.gate !== undefined) return this.gate.check();
    return this.failClosedWithoutProvider ? UNHEALTHY : NO_PROVIDER_RESULT;
  }
}
