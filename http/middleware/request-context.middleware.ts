/**
 * `RequestContextMiddleware` — HTTP spec §9, §3 step 2. Nothing here needs Tracing's
 * context; it binds `RequestContext` (locale, client version) for everything downstream
 * — guards, interceptors, handlers — and runs for routed requests only.
 *
 * `locale`: an explicit `?locale=` query override wins outright (highest
 * priority — a deliberate, per-call consumer choice); otherwise parsed from
 * `Accept-Language` per RFC 7231 (comma-separated `tag;q=value` entries,
 * highest `q` wins, `*` ignored as "no specific preference," a malformed
 * `q` value degrades to being ignored rather than throwing).
 *
 * Both values are sanitized (`context/locale.util.ts`): a locale must be a short, well-formed tag; a client version a short,
 * printable-ASCII string; anything else is treated as absent.
 *
 * `clientVersion`: read from `http.clientVersionHeader` (default
 * `x-client-version`) — spec §9 calls this "a project-defined header, e.g.
 * X-Client-Version" and does not fix the name; this implementation makes the
 * header name itself configurable via Config rather than hardcoding the
 * example literally (see SPEC-ERRATA.md E-H2).
 */
import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { CONFIG_SERVICE, type ConfigService } from '../../config/index.js';
import { runWithRequestContext } from '../context/request-context.store.js';
import type { RequestContext } from '../context/request-context.port.js';
import type { HttpConfig } from '../config/http.schema.js';
import {
  parseAcceptLanguage,
  sanitizeClientVersion,
  sanitizeLocale,
} from '../context/locale.util.js';
import { firstHeaderValue, firstQueryValue } from '../util/headers.util.js';

// Re-exported: the parser used to live in this file and is part of its tested surface.
export { parseAcceptLanguage } from '../context/locale.util.js';

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  private readonly clientVersionHeader: string;

  constructor(@Inject(CONFIG_SERVICE) config: ConfigService) {
    this.clientVersionHeader =
      config.getNamespace<HttpConfig>('http').clientVersionHeader;
  }

  use(req: Request, _res: Response, next: NextFunction): void {
    const ctx: RequestContext = {};
    // Both values are untrusted client input (they reach logs, metrics labels and cache keys): bounded + shape-checked, never
    // echoed raw. An empty, malformed or over-long `?locale=` counts as ABSENT, so `Accept-Language` still gets its turn.
    const locale =
      sanitizeLocale(firstQueryValue(req.query?.locale)) ??
      sanitizeLocale(
        parseAcceptLanguage(firstHeaderValue(req.headers['accept-language'])),
      );
    if (locale !== undefined) ctx.locale = locale;
    const clientVersion = sanitizeClientVersion(
      firstHeaderValue(req.headers[this.clientVersionHeader]),
    );
    if (clientVersion !== undefined) ctx.clientVersion = clientVersion;
    runWithRequestContext(ctx, () => next());
  }
}
