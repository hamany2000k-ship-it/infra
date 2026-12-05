/**
 * Applies Express's own body parsers with `http.bodyLimit` — HTTP spec §6. The config schema parses `bodyLimit` ("1mb", "512kb")
 * strictly at boot and this module hands the parsers a plain number of BYTES: handed the raw string, body-parser's `bytes` helper
 * reads `'none'` as "no limit at all" and `'10MiB'` as 10 bytes (see `config/http.schema.ts`).
 *
 * Applied via `app.use()` directly (not a `NestMiddleware` class): `app.use()` calls made right after `NestFactory.create()`
 * returns run before every `configure()`-registered `NestMiddleware`, so the body is already parsed by the time anything
 * downstream needs it.
 *
 * ── Raw body capture, for `WebhookVerificationGuard` (§10) ──────────────────
 * Most webhook signature schemes (Stripe, GitHub, Slack, Twilio …) sign the RAW request bytes, not the parsed object —
 * `JSON.stringify(req.body)` is not guaranteed byte-identical to what the sender signed. The parsers' own `verify` hook receives
 * that raw `Buffer` before parsing discards it; this stashes it onto `req.rawBody`.
 *   - Captured for JSON (`application/json` AND `application/*+json`, e.g. CloudEvents) AND for form bodies (Slack slash
 *     commands, Twilio) — signature schemes exist for both.
 *   - `rawBodyPaths` EMPTY → nothing is captured. (It used to capture every parsed body: each in-flight request then kept a second
 *     copy of its body — up to `bodyLimit` bytes — alive until the response ended, roughly doubling body memory under load, and any
 *     credential in it stayed reachable from `req`.) Non-empty → captured only for requests whose path is one of / under one of
 *     these prefixes (e.g. `['/webhooks']`). A webhook route needs its prefix listed: without it `WebhookVerificationGuard` fails closed.
 *
 * `urlencoded` defaults to the simple parser (`extended: false`): the extended (`qs`) parser is slower and has a larger attack
 * surface (deep nesting, many keys); opt in via `http.urlencoded.extended` only if a client really posts nested form fields.
 */
import { json, urlencoded, type Application, type Request } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseBodyLimit } from '../config/http.schema.js';
import { normalizeBodyParserErrors } from './body-parser-error.middleware.js';

export interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

export interface BodyParserOptions {
  /** `http.bodyLimit` in BYTES (the config schema parses and bounds it). A string is accepted for ad-hoc callers and tests and is
   *  validated by `parseBodyLimit` — body-parser's own parsing would turn `'none'` into "no limit" and `'10MiB'` into 10 bytes. */
  limit: number | string;
  /** Default `false`. */
  urlencodedExtended?: boolean;
  /** Max form fields per body. Default 100. */
  parameterLimit?: number;
  /** Path prefixes for which `req.rawBody` is captured. Empty/omitted = NO body keeps a raw copy. */
  rawBodyPaths?: readonly string[];
}

const JSON_TYPES = ['application/json', 'application/*+json'];
const DEFAULT_PARAMETER_LIMIT = 100;

/** `'/webhooks'` matches `/webhooks` and `/webhooks/stripe`, never `/webhooks-admin`. */
export function pathMatchesPrefix(path: string, prefix: string): boolean {
  const p =
    prefix.length > 1 && prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return path === p || path.startsWith(`${p}/`);
}

export function createRawBodyCapture(
  paths: readonly string[],
): (req: IncomingMessage, res: ServerResponse, buf: Buffer) => void {
  return (req, _res, buf) => {
    if (paths.length === 0) return; // nothing is captured unless a webhook prefix is configured (R3 M1)
    const url = (req as RequestWithRawBody).originalUrl ?? req.url ?? '/';
    const q = url.indexOf('?');
    const path = q === -1 ? url : url.slice(0, q);
    if (paths.some((prefix) => pathMatchesPrefix(path, prefix)))
      (req as RequestWithRawBody).rawBody = buf;
  };
}

/** A string limit goes through the strict parser; a number is used as is. Anything unusable throws — never "no limit". */
function resolveLimit(limit: number | string): number {
  const bytes = typeof limit === 'number' ? limit : parseBodyLimit(limit);
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 1)
    throw new Error(`Invalid body limit: ${String(limit)}`);
  return Math.floor(bytes);
}

export function applyBodyParsers(
  app: Application,
  options: number | string | BodyParserOptions,
): void {
  const o: BodyParserOptions =
    typeof options === 'object' ? options : { limit: options };
  const limit = resolveLimit(o.limit);
  const verify = createRawBodyCapture(o.rawBodyPaths ?? []);
  app.use(json({ limit, type: JSON_TYPES, verify }));
  app.use(
    urlencoded({
      extended: o.urlencodedExtended ?? false,
      limit,
      parameterLimit: o.parameterLimit ?? DEFAULT_PARAMETER_LIMIT,
      verify,
    }),
  );
  app.use(normalizeBodyParserErrors); // §6 — see that file's own header for why this is necessary
}
