/**
 * `logging.*` — registered by Logger itself via `ConfigModule.forFeature()`
 * (Config spec §12: every module registers its own namespace).
 *
 * ── Env-name ↔ key mapping ───────────────────────────────────────────────────
 * Config's env→path conversion lowercases a whole segment before re-title-casing each
 * `_`-joined piece (`MAX_SIZE_MB` → `maxSizeMb`, never `maxSizeMB`). A schema key spelled
 * differently would silently never receive its env var — keep the keys exactly as Config
 * produces them (`LOGGING__FILE__MAX_SIZE_MB`, `LOGGING__SENTRY__MIN_LEVEL`, …).
 *
 * ── Zod 4 notes ──────────────────────────────────────────────────────────────
 *  - A nested object with inner defaults uses `.prefault({})` (parse `{}` THROUGH the object so
 *    inner defaults apply). `.default({})` short-circuits in Zod 4 and would return a bare `{}`.
 *  - `.default(x)` takes the OUTPUT type (`[]` for a CSV list, not `''`).
 *  - Cross-field rules are `superRefine` on the object, before `.prefault`.
 *
 * ── Removed ──────────────────────────────────────────────────────────────────
 *  - `logging.http.*` (accepted by the old schema but no transport ever consumed it: a config
 *    that validates and silently does nothing). An HTTP sink is a custom transport.
 *  - `logging.sentry.tracesSampleRate`: Sentry is an ERROR sink here; spans belong to the app's
 *    OpenTelemetry pipeline, and running Sentry tracing next to it duplicates every span.
 */
import { z } from 'zod';
import { booleanSchema, csvArray, numberSchema } from '../../config/index.js';
import { LOG_LEVEL_ORDER } from '../logger.port.js';
import {
  DEFAULT_FILE_MAX_FILES,
  DEFAULT_FILE_MAX_SIZE_MB,
  DEFAULT_METADATA_SIZE_LIMIT_BYTES,
} from '../logger.constants.js';

const logLevel = z.enum(LOG_LEVEL_ORDER);

/** 0..1, parsed with the strict number grammar. */
const ratio = (fallback: number) =>
  numberSchema
    .pipe(
      z
        .number()
        .min(0, 'must be between 0 and 1')
        .max(1, 'must be between 0 and 1'),
    )
    .default(fallback);

const positiveInt = numberSchema.pipe(z.number().int().positive());

export const loggingConfigSchema = z.object({
  /** Hot-reload whitelisted (Config spec §10.1) — the exact leaf `logging.level`. */
  level: logLevel.default('info'),
  /** `"json"` in production by default, `"pretty"` in development/test — left unset here and
   *  resolved against `app.env` by LoggerModule (an explicit value always outranks a derived one). */
  format: z.enum(['json', 'pretty']).optional(),
  redact: z
    .object({
      /** Extra key-name patterns, or dotted paths (`user.ssn`, `payload.*.token`) — matched against
       *  the tail of the key path. */
      paths: csvArray(z.string().min(1)).default([]),
      /** Redact the built-in PII keys (email, phone, nationalId, dateOfBirth, …). On by default:
       *  a health-data platform should opt OUT of that deliberately, never in. */
      pii: booleanSchema.default(true),
    })
    .prefault({}),
  metadata: z
    .object({
      sizeLimitBytes: positiveInt.default(DEFAULT_METADATA_SIZE_LIMIT_BYTES),
      /** truncate-with-marker (recommended default) or reject-and-warn (§15). */
      sizeLimitPolicy: z.enum(['truncate', 'reject']).default('truncate'),
    })
    .prefault({}),
  sampling: z
    .object({
      /** Only TRACE/DEBUG/INFO are configurable — AUDIT/WARN/ERROR/FATAL are hard-pinned to
       *  100% in code (log-sampler.ts), never weakened by configuration (§16). */
      trace: ratio(1),
      debug: ratio(1),
      info: ratio(1),
    })
    .prefault({}),
  /**
   * §20 — File transport. Always JSON lines. `appPath` gets every level at or above `minLevel`;
   * `errorPath` additionally gets ERROR/FATAL. Rotation triggers on size, or on a calendar
   * boundary when `datePattern` is not `none`; `maxFiles` bounds ROTATED BACKUPS (floor 2).
   * In containers prefer stdout + the platform's log driver and leave this off.
   */
  file: z
    .object({
      enabled: booleanSchema.default(false),
      appPath: z.string().min(1).default('app.log'),
      errorPath: z.string().min(1).default('error.log'),
      /** Severity floor for this sink (audit is included from `info` up, as in the level order). */
      minLevel: logLevel.default('info'),
      maxSizeMb: positiveInt.default(DEFAULT_FILE_MAX_SIZE_MB),
      maxFiles: numberSchema
        .pipe(z.number().int().min(2, 'must be at least 2'))
        .default(DEFAULT_FILE_MAX_FILES),
      /** Gzips each rotated backup (not the active file). */
      compress: booleanSchema.default(true),
      datePattern: z.enum(['none', 'daily', 'hourly']).default('none'),
    })
    .superRefine((v, ctx) => {
      if (v.enabled && v.appPath === v.errorPath) {
        ctx.addIssue({
          code: 'custom',
          path: ['errorPath'],
          message:
            'logging.file.errorPath must differ from logging.file.appPath — writing both to one file defeats the split',
        });
      }
    })
    .prefault({}),
  /**
   * §24 — Sentry as an ERROR SINK. `environment` defaults to `app.env`, `release` to `app.version`
   * (resolved in logger.module.ts). `minLevel` decides what is sent at all: `error` (default) sends
   * error/fatal events only; `warn` additionally records warnings as breadcrumbs. AUDIT entries are
   * never sent to a third party, whatever the level.
   */
  sentry: z
    .object({
      enabled: booleanSchema.default(false),
      dsn: z
        .url({ protocol: /^https?$/, error: 'expected an https DSN URL' })
        .optional(),
      environment: z.string().min(1).optional(),
      release: z.string().min(1).optional(),
      minLevel: z.enum(['warn', 'error', 'fatal']).default('error'),
    })
    .superRefine((v, ctx) => {
      if (v.enabled && !v.dsn) {
        ctx.addIssue({
          code: 'custom',
          path: ['dsn'],
          message: 'required when logging.sentry.enabled is true',
        });
      }
    })
    .prefault({}),
});

export type LoggingConfig = z.infer<typeof loggingConfigSchema>;

/** `logging.sentry.dsn` is the one secret in this namespace (an ingest DSN is a bearer
 *  credential) — declared the same way Database declares `secretPaths: ['url']`. */
export const LOGGING_SECRET_PATHS = ['sentry.dsn'];
