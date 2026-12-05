/**
 * `GlobalExceptionFilter` — Errors spec §8. Registered globally via Nest's
 * `APP_FILTER` token by `ErrorsModule` (§15) — this is HTTP's own pipeline
 * step 11, the last stage HTTP only ever *lets run*, never implements itself
 * (HTTP spec §18 Anti-Pattern #4).
 *
 * PLATFORM: this filter writes through the Express response API (`status().json()`, `headersSent`,
 * `setHeader`, `destroy`). That is the project's declared platform (`http/bootstrap/platform.adapter.ts`
 * targets `@nestjs/platform-express`); a project that swaps to Fastify swaps this `send()`/`abort()` pair
 * together with that file — on a Fastify reply there is no `.json()`, and the response would never be sent.
 *
 * `res` is duck-typed (`status().json()`), not `express.Response` — matching
 * Logger's own `nest/logger.middleware.ts` choice not to add a real Express/
 * Fastify dependency for a shape this small.
 *
 * Hardening over the first implementation (review findings):
 *  - the filter itself NEVER throws — it is the last line of defence, and a throw here
 *    replaces the original error (an AppError whose `details` was circular became a generic
 *    500; a response already started raised ERR_HTTP_HEADERS_SENT out of the filter);
 *  - a response whose headers were already sent (streaming, a timeout that already answered)
 *    is aborted instead of re-written;
 *  - a non-HTTP host (rpc/graphql) is logged and the ORIGINAL exception re-thrown, not masked
 *    by a `TypeError: undefined.status`;
 *  - error responses are `Cache-Control: no-store`, and carry `Retry-After` when a 429 / 503 `AppError` declared one;
 *  - a request the timeout middleware already answered (`req.timedOut`) is a LATE COMPLETION, not a bug: counted in `lateResponses`,
 *    logged once at WARN, never Unknown, never a destroyed socket (R3 H3 — Node throws ERR_HTTP_HEADERS_SENT when the handler's
 *    `res.json()` runs after the middleware's `res.end()`);
 *  - a response that had already ENDED is left alone — destroying the socket then would cut a healthy keep-alive
 *    connection for no reason (only a response that started and did not finish is aborted);
 *  - the report is tagged with the host it came from (`http` / `other`), not always `http`;
 *  - log level follows the outcome (see `exception-logging.ts`).
 */
import {
  Catch,
  Inject,
  Injectable,
  Optional,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { ILogger } from '../../logger/index.js';
import { LOGGER_SERVICE } from '../../logger/index.js';
import {
  ERROR_MAPPER,
  ERROR_REPORTER,
  ERRORS_METRICS_COLLECTOR,
} from '../errors.tokens.js';
import type { ErrorMapper, MappedError } from '../mapping/error-mapper.port.js';
import type { ErrorsMetricsCollector } from '../metrics/errors.metrics.js';
import { ErrorReporter } from './error-reporter.js';

interface MinimalHttpResponse {
  headersSent?: boolean;
  /** True once `end()` has been called — the response is complete and there is nothing left to tell the client. */
  writableEnded?: boolean;
  status(code: number): { json(body: unknown): unknown };
  setHeader?(name: string, value: string): unknown;
  getHeader?(name: string): unknown;
  /** Destroys the socket — the only way to tell the client a half-sent response is broken. */
  destroy?(): unknown;
  end?(): unknown;
}

@Catch()
@Injectable()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly reporter: ErrorReporter;

  constructor(
    @Inject(ERROR_MAPPER) private readonly mapper: ErrorMapper,
    @Inject(LOGGER_SERVICE) logger: ILogger,
    @Inject(ERRORS_METRICS_COLLECTOR) metrics: ErrorsMetricsCollector,
    /** The application's shared reporter (one log budget for every filter instance). A hand-built filter without
     *  one gets a private reporter — same behaviour, its own budget. */
    @Optional() @Inject(ERROR_REPORTER) reporter?: ErrorReporter,
  ) {
    this.reporter = reporter ?? new ErrorReporter(logger, metrics);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const type =
      typeof host.getType === 'function' ? host.getType<string>() : 'http';

    // A request the timeout middleware already answered (503) and whose handler then finished or failed: the exception is a
    // consequence of the timeout, not a bug. Reporting it as Unknown would add a false "real bug" for every timed-out request, and
    // destroying its socket would cut a connection that is already closing.
    if (type === 'http' && this.isAfterTimeout(host)) {
      this.reporter.lateResponse(exception);
      return;
    }

    const mapped = this.mapper.mapToErrorResponse(exception);
    this.reporter.report(exception, mapped, type === 'http' ? 'http' : 'other'); // §11, §19 — the one guaranteed log + count site (rate-limited log, exact metrics)

    if (type !== 'http') throw exception;

    const res = host
      .switchToHttp()
      .getResponse<MinimalHttpResponse | undefined>();
    if (!res) return;
    if (res.headersSent) {
      this.reporter.lateResponse();
      if (!res.writableEnded) this.abort(res); // started and never finished: the only way to say "this is broken" is to cut it
      return;
    }
    this.send(res, mapped);
  }

  /** `req.timedOut` is the `connect-timeout` convention HTTP's timeout middleware follows; a plain property, so no import of HTTP. */
  private isAfterTimeout(host: ArgumentsHost): boolean {
    try {
      const req = host
        .switchToHttp()
        .getRequest<{ timedOut?: unknown } | undefined>();
      return req?.timedOut === true;
    } catch {
      return false;
    }
  }

  private send(
    res: MinimalHttpResponse,
    { status, body, retryAfterSeconds }: MappedError,
  ): void {
    try {
      res.setHeader?.('Cache-Control', 'no-store');
      // A rate limiter or gateway in front may already have set its own, more precise value — never overwrite it.
      if (
        retryAfterSeconds !== undefined &&
        res.getHeader?.('Retry-After') === undefined
      )
        res.setHeader?.('Retry-After', String(retryAfterSeconds));
    } catch {
      /* best-effort headers */
    }
    try {
      res.status(status).json(body);
    } catch {
      // `json()` stringifies BEFORE writing, so a throw here means nothing was sent: typically
      // a `details` value that cannot be serialized (circular, BigInt). Keep the status and
      // code — the client still learns WHAT happened — and drop only the offending details.
      try {
        res.status(status).json({
          code: body.code,
          message: body.message,
          ...(body.traceId !== undefined ? { traceId: body.traceId } : {}),
        });
      } catch {
        this.abort(res);
      }
    }
  }

  private abort(res: MinimalHttpResponse): void {
    try {
      if (typeof res.destroy === 'function') res.destroy();
      else res.end?.();
    } catch {
      /* nothing left to try */
    }
  }
}
