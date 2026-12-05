/**
 * Early correlation binding — HTTP spec §8, §3 step 1.
 *
 * WHY THIS EXISTS (and why it is not `TraceBindingMiddleware` any more). Layer 0's `TracingModule` and `LoggerModule` already wire
 * their own Nest middleware (`TracingHttpMiddleware`, `LoggerMiddleware`, `AccessLogMiddleware`) for every route, so HTTP must NOT
 * apply them again: a second `LoggerMiddleware` opens a second log context, and a second trace binding re-derives the id.
 * But those run as Nest middleware, i.e. AFTER every raw `app.use()` handler — the timeout, compression and the body parsers. A
 * request rejected by one of them (413, 415, malformed JSON, a timeout) therefore had NO correlation id: no header the client
 * could quote, and an error log line (Errors writes it) carrying a freshly minted id that appeared nowhere else.
 *
 * So the id is bound HERE, first in `configureHttpPlatform()`, around the whole remaining chain:
 *   - `deriveContext` adopts a well-formed inbound `x-correlation-id` or mints one (Tracing spec §4.2: never trusted as-is);
 *   - the id is echoed on the response, so even a rejected request carries it;
 *   - the SAME id is written back to the inbound header, so Tracing's own middleware — which runs later and derives again — adopts
 *     it instead of minting a second one. One request, one id, whichever middleware answers it.
 *
 * The header name is Tracing's (`CORRELATION_ID_HEADER`, imported — not re-typed). `http.correlationHeader` used to be configurable,
 * which could only ever produce two different ids on one request; it is gone. `layer1-composition.integration.spec.ts` proves, with
 * the real Tracing middleware in the chain, that one request still carries exactly one id.
 *
 * Never throws into the request path (Tracing is non-critical, Tracing spec §10): on failure the request continues unbound.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  CORRELATION_ID_HEADER,
  deriveContext,
  runWithContext,
} from '../../tracing/index.js';
import { firstHeaderValue } from '../util/headers.util.js';

/** Tracing's header name — the SAME constant Tracing's own middleware uses, so the two cannot drift apart. */
export const CORRELATION_HEADER = CORRELATION_ID_HEADER;

export function createContextBindingMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    let ctx;
    try {
      ctx = deriveContext({
        correlationId: firstHeaderValue(req.headers[CORRELATION_HEADER]),
      });
      req.headers[CORRELATION_HEADER] = ctx.correlationId;
      if (!res.headersSent)
        res.setHeader(CORRELATION_HEADER, ctx.correlationId);
    } catch {
      next();
      return;
    }
    runWithContext(ctx, () => next());
  };
}
