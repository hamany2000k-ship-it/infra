/**
 * AccessLogMiddleware — Logger spec §30/§31, replacing the old `LoggingInterceptor`.
 *
 * Why a middleware that listens to the response instead of an interceptor:
 *  - Interceptors run AFTER Guards, so a request rejected with 401/403/429 — the most
 *    security-relevant ones — produced no line at all. A middleware sees every request.
 *  - `tap()` fires per emission and not at all for an empty stream; the response `finish` event
 *    fires exactly once per completed response, whatever the handler returned.
 *  - The interceptor logged every thrown 4xx at ERROR with a stack (every 404 became an alert and
 *    a Sentry event). Severity here follows the STATUS: 5xx → error, 4xx → warn, otherwise info.
 *
 * One line per request, with: method, the matched ROUTE TEMPLATE (`/patients/:id`, never the raw
 * URL — bounded cardinality, and no query string / identifiers leaking into logs), status code and
 * duration. An unmatched request (404 scanners) logs a truncated path instead. `userId` comes from
 * the request's `LogContext` automatically once a Guard has enriched it. Client IPs are personal
 * data and are only included with `accessLog.includeIp`.
 *
 * Aborted requests (client closed the connection before the response finished) are logged once,
 * as a warning, with no status code.
 *
 * Duck-typed request/response shapes: Express 5 and Fastify both fit; this file imports neither.
 */
import { AsyncResource } from 'node:async_hooks';
import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import type {
  AccessLogOptions,
  ILogger,
  LogMetadata,
  LoggerModuleOptions,
} from '../logger.port.js';
import { LOGGER_OPTIONS, LOGGER_SERVICE } from '../logger.tokens.js';
import { getLogContext } from '../context/log-context.store.js';

/** `LogEntry.module` of every access-log line — the Sentry registration filters on it. */
export const ACCESS_LOG_MODULE = 'http.access';

export const DEFAULT_ACCESS_LOG_IGNORE_PATHS: readonly string[] = [
  '/health',
  '/metrics',
];

const MAX_UNMATCHED_PATH_CHARS = 200;
const MAX_USER_AGENT_CHARS = 200;

export interface AccessRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
  /** Express: mount path of the router that matched. */
  baseUrl?: string;
  /** Express: the matched route. */
  route?: { path?: unknown };
  /** Fastify: the matched route options. */
  routeOptions?: { url?: string };
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}
export interface AccessResponse {
  statusCode: number;
  writableFinished?: boolean;
  on(event: 'finish' | 'close', listener: () => void): unknown;
  getHeader?(name: string): number | string | string[] | undefined;
}

/** Segment-boundary prefix match: `/health` matches `/health` and `/health/live`, never `/healthy`. */
export function isIgnoredPath(
  path: string,
  prefixes: readonly string[],
): boolean {
  return prefixes.some(
    (p) => path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

export function routeTemplate(req: AccessRequest): string | undefined {
  const fastify = req.routeOptions?.url;
  if (typeof fastify === 'string' && fastify !== '') return fastify;
  const path = req.route?.path;
  // The catch-all the Logger/Tracing middleware itself is mounted on (`/{*splat}`, `/*splat`,
  // `/*`) is not a route a handler declared: a request that matched nothing else (a 404) still
  // "matches" it. Reporting it would hide the real unmatched path and merge every 404 into one
  // label, so it counts as unmatched.
  if (typeof path === 'string' && !CATCH_ALL_ROUTE_RE.test(path))
    return `${req.baseUrl ?? ''}${path}` || '/';
  return undefined;
}

const CATCH_ALL_ROUTE_RE = /^\/?(?:\{\*\w*\}|\*\w*)$/;

const firstHeader = (v: string | string[] | undefined): string | undefined =>
  Array.isArray(v) ? v[0] : v;

@Injectable()
export class AccessLogMiddleware implements NestMiddleware {
  private readonly logger: ILogger;
  private readonly enabled: boolean;
  private readonly ignorePaths: readonly string[];
  private readonly includeIp: boolean;

  constructor(
    @Inject(LOGGER_SERVICE) logger: ILogger,
    @Inject(LOGGER_OPTIONS) options: LoggerModuleOptions,
  ) {
    const access: AccessLogOptions = options.accessLog ?? {};
    this.logger = logger.child({ module: ACCESS_LOG_MODULE });
    this.enabled = access.enabled ?? true;
    this.ignorePaths = access.ignorePaths ?? DEFAULT_ACCESS_LOG_IGNORE_PATHS;
    this.includeIp = access.includeIp ?? false;
  }

  use(req: AccessRequest, res: AccessResponse, next: () => void): void {
    if (!this.enabled) return next();
    const rawUrl = req.originalUrl ?? req.url ?? '';
    const path = rawUrl.split('?', 1)[0] ?? '';
    if (isIgnoredPath(path, this.ignorePaths)) return next();

    const startedAt = getLogContext()?.startTime ?? Date.now();
    let done = false;
    // `finish`/`close` can be emitted from the socket's async context, not the request's. Binding
    // the callback to THIS execution context keeps the LogContext (userId) and the trace context
    // (traceId/correlationId) on the line.
    const complete = AsyncResource.bind((aborted: boolean) => {
      if (done) return;
      done = true;
      try {
        this.log(req, res, path, Date.now() - startedAt, aborted);
      } catch {
        /* an access log must never affect the response */
      }
    });
    res.on('finish', () => complete(false));
    res.on('close', () => complete(!res.writableFinished));
    next();
  }

  private log(
    req: AccessRequest,
    res: AccessResponse,
    path: string,
    durationMs: number,
    aborted: boolean,
  ): void {
    const route = routeTemplate(req);
    const meta: LogMetadata = {
      method: req.method,
      route: route ?? 'unmatched',
      durationMs,
    };
    if (route === undefined)
      meta.path = path.slice(0, MAX_UNMATCHED_PATH_CHARS);
    const userAgent = firstHeader(req.headers?.['user-agent']);
    if (userAgent) meta.userAgent = userAgent.slice(0, MAX_USER_AGENT_CHARS);
    if (this.includeIp) {
      const ip = req.ip ?? req.socket?.remoteAddress;
      if (ip) meta.ip = ip;
    }

    if (aborted) {
      this.logger.warn('HTTP request aborted by client', meta);
      return;
    }
    const status = res.statusCode;
    meta.statusCode = status;
    const length = Number(res.getHeader?.('content-length'));
    if (Number.isFinite(length)) meta.responseBytes = length;

    if (status >= 500)
      this.logger.error('HTTP request failed', undefined, meta);
    else if (status >= 400) this.logger.warn('HTTP request rejected', meta);
    else this.logger.info('HTTP request completed', meta);
  }
}
