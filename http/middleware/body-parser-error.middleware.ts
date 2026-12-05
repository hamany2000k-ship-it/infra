/**
 * Normalizes `express.json()`/`express.urlencoded()`'s own errors into real Nest `HttpException`s — a gap HTTP spec §6 doesn't
 * name explicitly but a genuinely necessary piece for §6's own goal ("a request exceeding this is rejected with a clear
 * client-facing error") to actually hold.
 *
 * `body-parser` reports an oversized body (and a malformed-JSON body) as plain `http-errors`-style objects — a numeric `.status`,
 * NOT Nest's `HttpException` (no `.getStatus()` method, so `instanceof HttpException` is false). Errors' mapper has a fallback
 * for such objects (case 2b), but converting here keeps the body-parser contract explicit and independent of that fallback.
 *
 * Client-facing messages are FIXED strings. `err.message` of a malformed-JSON error is the JSON parser's own text (token and
 * position — parser internals), so it is never echoed; the original error is kept as the exception's `cause` for the log line
 * Errors' filter writes.
 *
 * This file does NOT import Errors (no lateral Layer-1 dependency, HTTP spec §14) — it only constructs ordinary `@nestjs/common`
 * `HttpException` subtypes. An Express ERROR-HANDLING middleware (4-argument signature), registered via `app.use()` immediately
 * after the body parsers it is normalizing errors FROM.
 */
import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { ErrorRequestHandler } from 'express';

interface HttpErrorsStyleError extends Error {
  status?: number;
  statusCode?: number;
}

function isHttpErrorsStyle(err: unknown): err is HttpErrorsStyleError {
  if (!(err instanceof Error) || 'getStatus' in err) return false; // already a real HttpException — leave it alone
  const e = err as HttpErrorsStyleError;
  return typeof e.status === 'number' || typeof e.statusCode === 'number';
}

export const normalizeBodyParserErrors: ErrorRequestHandler = (
  err,
  _req,
  _res,
  next,
) => {
  if (!isHttpErrorsStyle(err)) {
    next(err); // not a body-parser-shaped error — pass through unchanged
    return;
  }
  const status = err.status ?? err.statusCode;
  switch (status) {
    case 413:
      next(
        new PayloadTooLargeException('Request body is too large', {
          cause: err,
        }),
      );
      return;
    case 415:
      next(
        new UnsupportedMediaTypeException(
          'Unsupported content type or content encoding',
          { cause: err },
        ),
      );
      return;
    case 400:
      next(new BadRequestException('Malformed request body', { cause: err }));
      return;
    default:
      next(err); // an unrecognized body-parser-ish error — Errors' own mapping still handles it safely
  }
};
