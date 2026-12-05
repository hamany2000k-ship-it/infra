/**
 * `http.*` — registered by HTTP itself via `ConfigModule.forFeature()` (Config spec §12: every module registers its own
 * namespace).
 *
 * The `credentials=true` + wildcard-`origin` rejection (HTTP spec §5, Config spec §7.3) is enforced HERE, inside this schema's
 * own `.superRefine()` — it is a same-namespace (`http.cors.*`) field-pairing rule, not a cross-NAMESPACE one, so it doesn't need
 * Config's `registerCrossValidation()` mechanism (reserved for rules spanning two different namespaces).
 *
 * Secure by default (same stance as the Security schema): every default below is the restrictive choice.
 *
 * ── Zod 4 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * Every nested object is defaulted with `.prefault({})`, not `.default({})`. In Zod 4 `.default(v)` short-circuits: `v` is the
 * OUTPUT and is returned WITHOUT parsing, so `.default({})` on an object whose fields have their own defaults would yield `{}`
 * (and does not type-check). `.prefault(v)` feeds `v` through the schema as INPUT, which is the Zod 3 behaviour this file relies on.
 */
import { z } from 'zod';
import { booleanSchema, csvArray, numberSchema } from '../../config/index.js';

const intIn = (min: number, max: number) =>
  numberSchema.pipe(z.number().int().min(min).max(max));

/**
 * A browser sends `Origin: scheme://host[:port]` — never a path, never a trailing slash, never a default port. A configured value
 * that is not exactly that can NEVER match a real request, so CORS would silently reject every call from that site; fail at boot.
 */
const originOnly = z
  .url()
  .max(2048)
  .refine(
    (value) => {
      try {
        return new URL(value).origin === value;
      } catch {
        return false;
      }
    },
    {
      message:
        'must be an origin only — scheme://host[:port], with no path, no trailing slash and no default port (e.g. https://app.example.com)',
    },
  );

/** A path prefix a request URL can start with: `/events`, `/api/stream`. No whitespace, no wildcards, no query. */
const pathPrefix = z
  .string()
  .max(200)
  .regex(
    /^\/[^\s?#*]*$/,
    'must start with "/" and contain no whitespace, "?", "#" or "*"',
  );

// ── bodyLimit ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// `express.json({ limit })` hands a STRING to the `bytes` package, which answers `null` for `'none'` (→ body-parser treats a null
// limit as NO LIMIT: the size cap silently disappears) and parses `'10MiB'` as `parseInt` → 10 BYTES (every real POST then gets 413).
// So the value is parsed HERE, strictly, at boot, and the parser receives plain bytes: a number needs no re-interpretation.
const BODY_LIMIT_FORM = /^(?:(\d+) ?b|(\d+(?:\.\d+)?) ?(kb|mb|gb))$/i;
const BODY_LIMIT_UNITS: Record<string, number> = {
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
};
/** Hard ceiling for `http.bodyLimit`. Uploads belong on a dedicated route with its own (streaming) handling, not on a global limit. */
export const MAX_BODY_LIMIT_BYTES = 100 * 1024 ** 2;

/** `'1mb'` → 1048576. `undefined` for anything that is not exactly `<digits>[.<digits>] (b|kb|mb|gb)` (case-insensitive). */
export function parseBodyLimit(text: string): number | undefined {
  const m = BODY_LIMIT_FORM.exec(text.trim());
  if (m === null) return undefined;
  const bytes =
    m[1] !== undefined
      ? Number(m[1])
      : Number(m[2]) * (BODY_LIMIT_UNITS[m[3]!.toLowerCase()] ?? Number.NaN);
  return Number.isFinite(bytes) ? Math.floor(bytes) : undefined;
}

const bodyLimit = z
  .string()
  .max(16)
  .transform((text, ctx): number => {
    const bytes = parseBodyLimit(text);
    if (bytes === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `http.bodyLimit "${text}" is not a size — use <number><b|kb|mb|gb>, e.g. "1mb" ("none" and "MiB" units are not accepted: they remove or distort the limit)`,
      });
      return z.NEVER;
    }
    if (bytes < 1 || bytes > MAX_BODY_LIMIT_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `http.bodyLimit must be between 1 byte and ${MAX_BODY_LIMIT_BYTES / 1024 ** 2}mb`,
      });
      return z.NEVER;
    }
    return bytes;
  });

export const httpConfigSchema = z
  .object({
    cors: z
      .object({
        origins: csvArray(originOnly.or(z.literal('*'))),
        credentials: booleanSchema.default(false),
        /** How long a browser may cache a preflight result. Without it Chromium re-sends OPTIONS roughly every 5 s per endpoint. */
        maxAgeSeconds: intIn(0, 86_400).default(7200),
      })
      .superRefine((v, ctx) => {
        if (v.credentials && v.origins.includes('*')) {
          ctx.addIssue({
            code: 'custom',
            path: ['credentials'],
            message:
              'http.cors.credentials cannot be true when http.cors.origins includes the wildcard "*" (§5, §7.3)',
          });
        }
      }),
    /** Maximum request body, as `<number><b|kb|mb|gb>` ("1mb", "512kb"). Validated at boot and handed to the body parsers as a plain
     *  number of BYTES — see above. One global limit: it applies to every route, before authentication. */
    bodyLimit: bodyLimit.default(1024 ** 2), // `.default` takes the OUTPUT: 1 MiB, no string to parse
    urlencoded: z
      .object({
        /** `true` switches to the `qs` parser (nested form fields). Slower and a larger attack surface — leave off unless needed. */
        extended: booleanSchema.default(false),
        parameterLimit: intIn(1, 10_000).default(100),
      })
      .prefault({}),
    rawBody: z
      .object({
        /** Path prefixes (e.g. "/webhooks,/integrations/stripe") whose requests keep `req.rawBody` for signature verification.
         *  EMPTY = capture NOTHING. (It used to mean "every parsed body": each in-flight request then kept a second copy of its body
         *  — up to `bodyLimit` bytes — alive until the response ended, and credentials in that copy stayed reachable from `req`.) */
        paths: csvArray(
          z
            .string()
            .max(200)
            .regex(/^\/\S*$/, 'must start with "/" and contain no whitespace'),
        ).prefault(''),
      })
      .prefault({}),
    timeout: z
      .object({
        requestMs: numberSchema
          .pipe(z.number().int().positive())
          .default(30_000),
        /** Path prefixes of routes that legitimately outlive `requestMs` — Server-Sent Events, long-poll. They are NOT exempt from
         *  a limit: they get `streamMaxMs` instead (and are cut at it). Empty = none; every route is bounded by `requestMs`. */
        streamPaths: csvArray(pathPrefix).prefault(''),
        /** Maximum lifetime of a `streamPaths` request. Clients are expected to reconnect (EventSource does so by itself). */
        streamMaxMs: intIn(1_000, 86_400_000).default(3_600_000),
      })
      .prefault({}),
    clientVersionHeader: z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^[a-z0-9-]+$/,
        'must be lowercase letters, digits and "-" — Node lowercases incoming header names, so anything else never matches',
      )
      .default('x-client-version'),
    health: z
      .object({
        /** Return per-dependency `components` from the (unauthenticated) `/health/ready`. Off: `{ status }` only. */
        exposeDetails: booleanSchema.default(false),
        /**
         * What `/health/ready` does when NO `READINESS_PROVIDER` is registered (the Health module is not part of the app yet).
         * `true` → 503 (fail closed). `false` → report healthy without checking anything (fail open). UNSET → decided by the
         * environment: closed in production, open elsewhere. Failing open in production sends traffic to an instance whose
         * database may be dead, and defeats a rolling deploy's ability to detect a bad release — so the safe choice must be the
         * default, and the unsafe one an explicit, visible decision (`HTTP__HEALTH__FAIL_WITHOUT_PROVIDER=false`).
         */
        failWithoutProvider: booleanSchema.optional(),
        /** Readiness result cache; 0 disables. Keeps probe traffic from multiplying dependency checks. */
        readinessCacheMs: intIn(0, 60_000).default(1000),
        /** Hard budget for one readiness evaluation; exceeding it reports `unhealthy`. Keep below the orchestrator's probe timeout. */
        readinessTimeoutMs: intIn(100, 60_000).default(3000),
      })
      .prefault({}),
    /** Graceful shutdown (§12) — the numbers `main.ts` hands to `installGracefulShutdown()`. Operators tune these per orchestrator
     *  without a rebuild; size the orchestrator's grace period (`terminationGracePeriodSeconds`) ABOVE their sum. */
    shutdown: z
      .object({
        /** Time between readiness flipping to 503 and the listener closing. 0 is right for a single instance or a dev machine; on
         *  Kubernetes / an ALB set ~5000 so the load balancer stops routing here BEFORE connections start being refused. */
        drainDelayMs: intIn(0, 120_000).default(0),
        /** Budget for in-flight requests to finish after the listener closes; whatever is still running then is cut. Must be at
         *  least `timeout.requestMs`, or a request that is still within its own budget would be killed by a deploy. */
        timeoutMs: intIn(1_000, 600_000).default(30_000),
        /** Budget for `app.close()` — every module's own shutdown hooks (Tracing's flush, Logger's flush, pools). */
        closeTimeoutMs: intIn(1_000, 600_000).default(10_000),
      })
      .prefault({}),
  })
  .superRefine((v, ctx) => {
    if (v.shutdown.timeoutMs < v.timeout.requestMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['shutdown', 'timeoutMs'],
        message: `http.shutdown.timeoutMs (${v.shutdown.timeoutMs}) must be >= http.timeout.requestMs (${v.timeout.requestMs}): otherwise a deploy cuts requests that are still within their own time budget`,
      });
    }
  });

/** Parsed `http.*`. */
export type HttpConfig = z.output<typeof httpConfigSchema>;
