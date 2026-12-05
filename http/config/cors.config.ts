/**
 * Builds the CORS options `app.enableCors()` expects, from `http.cors.*` — HTTP spec §5.
 *
 * The `credentials=true` + wildcard-origin combination is rejected at Config BOOT TIME already (this namespace's own schema,
 * `config/http.schema.ts`) — by the time this factory runs, that combination is structurally impossible, so this function does
 * not re-check it.
 *
 * Two options matter more than they look:
 *  - `exposedHeaders`: a browser only lets page JavaScript read CORS-safelisted response headers. Without listing the correlation
 *    header (Tracing's `x-correlation-id`) and `Retry-After` an SPA can never read the id it must quote to support, nor honour a
 *    429/503 back-off.
 *  - `maxAge`: lets the browser cache the preflight, instead of an extra OPTIONS round-trip before most real requests.
 * `allowedHeaders` is left unset on purpose: the `cors` package then reflects `Access-Control-Request-Headers`, so custom request
 * headers (correlation id, client version, idempotency key) pass without a list that has to be kept in sync.
 */
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { CORRELATION_HEADER } from '../middleware/context-binding.middleware.js';
import type { HttpConfig } from './http.schema.js';

export const API_DEPRECATION_HEADERS = [
  'deprecation',
  'sunset',
  'link',
] as const;

export function buildCorsOptions(http: HttpConfig): CorsOptions {
  const { origins, credentials, maxAgeSeconds } = http.cors;
  // A literal '*' token becomes the literal `Access-Control-Allow-Origin: *` header (via the `cors` package's own `origin: '*'`
  // string form) — NOT `origin: true` (which REFLECTS the request's own Origin header instead of emitting a literal "*", a
  // materially different and narrower behavior the config value doesn't ask for).
  const origin: CorsOptions['origin'] = origins.includes('*') ? '*' : origins;
  return {
    origin,
    credentials,
    exposedHeaders: [
      CORRELATION_HEADER,
      'retry-after',
      ...API_DEPRECATION_HEADERS,
    ],
    maxAge: maxAgeSeconds,
  };
}
