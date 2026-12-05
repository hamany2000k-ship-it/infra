/**
 * Request timeout — HTTP spec §7.2. `http.timeout.requestMs` bounds an individual request's ENTIRE remaining lifetime —
 * including CORS/body-parsing/compression, not just Nest's own controller pipeline — so this is a plain FACTORY-PRODUCED
 * Express `RequestHandler`, applied via `app.use()` in `bootstrap/platform.adapter.ts`, NOT a `NestMiddleware` class wired
 * through `configure()`.
 *
 * Verified empirically while building this module: an `app.use()` call made right after `NestFactory.create()` returns runs
 * BEFORE every `configure()`-registered `NestMiddleware`. Only a plain, pre-Nest-pipeline Express middleware can correctly wrap
 * the WHOLE thing.
 *
 * ── Node has no true cancellation — what this can and cannot guarantee ───────
 * If the timeout fires while a handler is still awaiting I/O, this middleware answers 503 and closes the connection; it CANNOT
 * force the still-running handler to stop (no JS runtime can) — the same limitation every Express timeout middleware has
 * (`connect-timeout` included). It sets `req.timedOut = true` (the `connect-timeout` convention) so cooperating downstream code
 * CAN stop early — and Errors' filter reads it: a handler that finishes AFTER the 503 is a late completion, not a bug. Because the
 * handler may still finish its side effects, clients that retry a 503'd write MUST send an idempotency key.
 *
 * ── After the first byte ─────────────────────────────────────────────────────
 * The timer is not cancelled when the response STARTS (it used to be, which is why a handler that sent headers and one chunk and
 * then stalled stayed open forever — holding its socket and buffers). Once headers are out no status can be sent, so the only
 * honest signal is to cut the connection: the socket is destroyed, `http_request_timeouts_after_headers_total` counts it, and the
 * client sees an aborted response rather than a "complete" truncated one. It is cleared when the response FINISHES or the client goes.
 *
 * ── Routes that legitimately live longer (SSE, long-poll) ────────────────────
 * `streamPaths` (config: `http.timeout.streamPaths`) name path prefixes bounded by `streamMaxMs` instead of `timeoutMs`. They are NOT
 * unbounded: a stream that is never cut holds a socket for as long as a client (or a half-dead NAT mapping) keeps it. The cut is the
 * same destroy; an `EventSource` reconnects by itself.
 *
 * ── Delivery of the 503 itself ───────────────────────────────────────────────
 * The response is written with `Connection: close` and the socket is destroyed only AFTER the response has finished
 * (`finish`), with a short grace timer as a backstop. Destroying the socket in the same tick as `end()` can discard bytes still
 * sitting in Node's write buffer (TLS and slow readers make that real), turning a clean 503 into a connection reset.
 *
 * The body is Errors' wire contract (`{ code, message, traceId? }`), written directly (a raw `app.use()` middleware sits outside
 * Nest's exception filter). `traceId` comes from the context bound by `context-binding.middleware.ts` — present only when a real
 * span exists, never a placeholder. `Retry-After` tells well-behaved clients and proxies when to retry.
 *
 * Status **503** (not 408, not 504): 408 is defined by RFC 9110 as the SERVER waiting on the CLIENT to finish SENDING a request
 * — the opposite direction; 504 is conventionally a reverse proxy's own upstream-timeout signal. 503 — "temporarily unable to
 * handle this, try again" — is also the status Errors' `ServiceUnavailableError` uses (Errors spec §6): one consistent
 * "retryable, transient" signal across the codebase.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getTraceContext } from '../../tracing/index.js';
import { pathMatchesPrefix } from './body-parser.config.js';
import { pathOnly } from '../util/headers.util.js';

export interface TimedOutRequest extends Request {
  timedOut?: boolean;
}

export interface TimeoutEvent {
  method: string;
  /** Request URL as received (may include the query string — callers must strip it before logging). */
  url: string;
  timeoutMs: number;
  /** `before-headers`: answered 503. `after-headers`: the response had already started, so the connection was cut. */
  phase: 'before-headers' | 'after-headers';
  /** The request matched `streamPaths` (its limit is `streamMaxMs`). */
  stream: boolean;
}

export interface TimeoutMiddlewareOptions {
  /** Called once per timed-out request (logging/metrics). Never allowed to break the response — exceptions are swallowed. */
  onTimeout?: (event: TimeoutEvent) => void;
  /** Called when `onTimeout` throws (so the failure is counted, not silent). */
  onObserverFailure?: () => void;
  /** Backstop for destroying the socket if `finish` never fires (slow reader). Default 1000 ms. */
  destroyGraceMs?: number;
  /** Path prefixes bounded by `streamMaxMs` instead of `timeoutMs`. */
  streamPaths?: readonly string[];
  /** Lifetime of a `streamPaths` request. Required whenever `streamPaths` is non-empty. */
  streamMaxMs?: number;
}

const DEFAULT_DESTROY_GRACE_MS = 1000;

export function createTimeoutMiddleware(
  timeoutMs: number,
  options: TimeoutMiddlewareOptions = {},
): RequestHandler {
  const graceMs = options.destroyGraceMs ?? DEFAULT_DESTROY_GRACE_MS;
  const streamPaths = options.streamPaths ?? [];
  const streamMaxMs = options.streamMaxMs ?? timeoutMs;

  const bodyFor = (limitMs: number): string => {
    const traceId = getTraceContext()?.traceId;
    return JSON.stringify({
      code: 'SERVICE_UNAVAILABLE',
      message: `Request exceeded ${limitMs}ms`,
      ...(traceId !== undefined ? { traceId } : {}),
    });
  };

  return (req: TimedOutRequest, res: Response, next: NextFunction) => {
    const stream =
      streamPaths.length > 0 &&
      streamPaths.some((prefix) =>
        pathMatchesPrefix(pathOnly(req.originalUrl ?? req.url), prefix),
      );
    const limitMs = stream ? streamMaxMs : timeoutMs;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.timedOut = true;
      const afterHeaders = res.headersSent;

      try {
        options.onTimeout?.({
          method: req.method,
          url: req.originalUrl ?? req.url,
          timeoutMs: limitMs,
          phase: afterHeaders ? 'after-headers' : 'before-headers',
          stream,
        });
      } catch {
        try {
          options.onObserverFailure?.(); // observability must never break the response path — but a broken observer must be visible
        } catch {
          /* nothing further to try */
        }
      }

      if (afterHeaders) {
        // No status can be sent any more. Cut the connection so the client sees an ABORTED response, not a quietly truncated one.
        req.destroy();
        res.destroy();
        return;
      }

      const body = bodyFor(limitMs);
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', String(Buffer.byteLength(body)));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '1');
      res.setHeader('Connection', 'close');
      res.end(body);

      const destroy = (): void => {
        req.destroy();
        res.socket?.destroy();
      };
      if (res.writableFinished) {
        destroy();
        return;
      }
      res.once('finish', destroy);
      const backstop = setTimeout(destroy, graceMs);
      backstop.unref?.();
      res.once('close', () => clearTimeout(backstop));
    }, limitMs);
    timer.unref?.(); // never keeps the process alive on its own (matters for graceful shutdown, §12)

    const clear = (): void => {
      settled = true;
      clearTimeout(timer);
    };
    res.on('finish', clear); // the response completed — the normal case
    res.on('close', clear); // client disconnected — nothing left to time out

    next();
  };
}
