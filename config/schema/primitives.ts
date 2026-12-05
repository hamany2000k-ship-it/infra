/**
 * Primitive schemas — Config spec §7.10 (plus `booleanSchema` / `numberSchema`,
 * see the note below).
 *
 * Env vars are ALWAYS strings, and coercion happens in the schema, never in the
 * loader (§5.1). `z.coerce.boolean()` is a trap ("false" → true), and
 * `z.coerce.number()` is a trap too: it turns "" into 0, and it accepts `0x10`, `1e3`
 * and `Infinity` because it is just `Number(value)`. So numbers are parsed here by a
 * STRICT decimal grammar first (review M3) and only then handed to `z.number()`, which
 * itself rejects NaN and ±Infinity in Zod 4.
 */
import { z, type ZodType } from 'zod';

/** `-12`, `+7`, `0042` — decimal integer only. */
const DECIMAL_INTEGER_RE = /^[+-]?\d+$/;
/** `-1.5`, `.5`, `3.` , `42` — plain decimal, no exponent, no hex, no `Infinity`/`NaN`. */
const DECIMAL_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/**
 * Strings must match the grammar and are then converted; anything else is passed through
 * for `z.number()` to judge (a real number from a programmatic source is fine). A string
 * that does not match becomes NaN, which `z.number()` rejects with a precise issue.
 */
const parseDecimal =
  (grammar: RegExp) =>
  (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const s = value.trim();
    return grammar.test(s) ? Number(s) : Number.NaN;
  };

export const portSchema = z.preprocess(
  parseDecimal(DECIMAL_INTEGER_RE),
  z
    .number({ error: 'expected a port number (decimal integer)' })
    .int()
    .min(1)
    .max(65535),
);

const DURATION_RE = /^(\d+)(ms|s|m|h|d)$/;
const DURATION_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
/** One year. A longer "timeout" is a typo (`999999d`) far more often than intent (review M3). */
export const MAX_DURATION_SECONDS = 365 * 86_400;

/**
 * Accepts "900s", "30d", "2h", "1500ms", etc. Always normalizes to a plain number
 * of SECONDS for the consuming module — never a string downstream.
 * `0s` is accepted (modules use 0 for "disabled"); anything above one year, and anything
 * that would overflow to Infinity, is rejected.
 */
export const durationSchema = z
  .string()
  .regex(DURATION_RE, 'expected a duration like "900s", "30d", "2h"')
  .transform((s, ctx) => {
    const [, num, unit] = DURATION_RE.exec(s) as RegExpExecArray;
    const seconds = (Number(num) * DURATION_UNIT_MS[unit]) / 1000;
    if (!Number.isFinite(seconds) || seconds > MAX_DURATION_SECONDS) {
      ctx.issues.push({
        code: 'custom',
        message: 'duration is too large (maximum 365d)',
        input: s,
      });
      return z.NEVER;
    }
    return seconds;
  });

const MIME_RE = /^[a-z]+\/[a-z0-9.+-]+$/i;
export const mimeSchema = z
  .string()
  .regex(MIME_RE, 'expected a MIME type like "image/jpeg"');

/** §7.5 — shape only; secret-ness is declared via `RegisterOptions.secretPaths`, never inferred. */
export const secretValueSchema = z.string().min(1);

/**
 * §7.8 — the ONLY place comma-separated values become arrays.
 * Deviation from the literal one-liner: an entirely empty string is an empty
 * list (not `['']`), so `LOGGING__REDACT__PATHS=` means "none". `a,,b` still
 * yields an empty element and fails the item schema visibly.
 *
 * The explicit return type keeps the string input visible to `z.input<>` and lets the item
 * schema stay generic (Zod 4's `.pipe()` requires the next stage to accept the previous
 * stage's output exactly).
 */
export const csvArray = <T extends ZodType>(
  item: T,
): ZodType<Array<z.output<T>>, string> =>
  z
    .string()
    .transform((s) =>
      s.trim() === '' ? [] : s.split(',').map((x) => x.trim()),
    )
    .pipe(z.array(item) as unknown as ZodType<Array<z.output<T>>, string[]>);

/** Strict env-friendly boolean: true|false|1|0 (case-insensitive) or a real boolean. */
export const booleanSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v;
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
    return v;
  },
  z.boolean({ error: 'expected a boolean (true|false|1|0)' }),
);

/**
 * Finite decimal number from an env string. Empty string is NOT 0; `Infinity`, `NaN`,
 * hex (`0x10`) and exponent (`1e3`) forms are rejected.
 */
export const numberSchema = z.preprocess(
  parseDecimal(DECIMAL_NUMBER_RE),
  z.number({ error: 'expected a finite decimal number' }),
);
