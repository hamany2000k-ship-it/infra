/**
 * TracingHttpMiddleware — Tracing spec §8.1 (the HTTP boundary).
 *
 * `instrumentation-http` has already created and activated the SERVER span by the time Nest's
 * middleware runs, so this is ID-resolution only (`deriveContext`) plus binding the result for the
 * rest of the request (`runWithContext`) — it never creates a span itself.
 *
 *  - An inbound `x-correlation-id` is adopted only if it passes Tracing's own sanitisation
 *    (length/charset); otherwise a fresh UUID is generated. It is never trusted as-is.
 *  - The resolved id is echoed back as the `x-correlation-id` response header, so a client (or a
 *    support ticket) can quote the id that appears in every log line for that request.
 *  - Never throws into the request path (Tracing is non-critical, §10): on any failure the request
 *    simply continues without a bound context.
 */
import { Injectable, type NestMiddleware } from '@nestjs/common';
import { runWithContext } from './tracing.context.js';
import { deriveContext } from './tracing.propagation.js';

export const CORRELATION_ID_HEADER = 'x-correlation-id';

export interface TracingHttpRequest {
  headers: Record<string, string | string[] | undefined>;
}
export interface TracingHttpResponse {
  setHeader(name: string, value: string): unknown;
  headersSent?: boolean;
}

const first = (v: string | string[] | undefined): string | undefined =>
  Array.isArray(v) ? v[0] : v;

@Injectable()
export class TracingHttpMiddleware implements NestMiddleware {
  use(
    req: TracingHttpRequest,
    res: TracingHttpResponse,
    next: () => void,
  ): void {
    let ctx;
    try {
      ctx = deriveContext({
        correlationId: first(req.headers[CORRELATION_ID_HEADER]),
      });
      if (!res.headersSent)
        res.setHeader(CORRELATION_ID_HEADER, ctx.correlationId);
    } catch {
      return next();
    }
    runWithContext(ctx, next);
  }
}
