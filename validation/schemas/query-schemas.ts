/**
 * Transport-coercion primitives for query strings and route params — Validation spec §6.
 *
 * Query strings and route params arrive as STRINGS, and spec §6 makes coercion the schema author's job.
 * The two shapes that authors keep getting wrong are provided here once, correctly, so that "the schema
 * author's job" is one line and cannot be written in the broken way:
 *
 *  - `queryBoolean()` is §6's mandated `z.enum(['true','false']).transform(...)`. The obvious alternative,
 *    `z.coerce.boolean()`, is `Boolean(value)`: the string `'false'` is truthy, so `?published=false`
 *    silently means TRUE (banned inside `validation/` by `boundary.spec.ts`; domain schemas need the same ban as a lint rule — the
 *    scan covers only this folder).
 *  - `queryInt()` accepts DECIMAL INTEGERS only. `z.coerce.number()` is `Number(value)`: `''` and `' '`
 *    become 0, `'0x10'` becomes 16, `'1e3'` becomes 1000, `'Infinity'` passes `.min()`; and a repeated
 *    parameter (`?page=1&page=2`) is an ARRAY, which `Number()` turns into NaN — a confusing message at best.
 *    Here every one of those is a clean 400.
 *
 * Mechanism, not business shape (§3): no limits are baked in beyond the ones the caller passes.
 */
import { z } from 'zod';
import { assertWholeNumber, markBoundedByConstruction } from './primitives.js';

const DECIMAL_INTEGER = /^-?\d{1,15}$/;

export function queryBoolean(options: { default?: boolean } = {}) {
  const base = z.enum(['true', 'false']);
  return (
    options.default === undefined
      ? base
      : base.default(options.default ? 'true' : 'false')
  ).transform((v) => v === 'true');
}

/** The regex accepts at most 15 digits, so a default / bound beyond this could never be sent by a client. */
const LARGEST_QUERY_INT = 999_999_999_999_999;

export function queryInt(
  options: { min?: number; max?: number; default?: number } = {},
) {
  // Fail at DECLARATION (module load), not on the first request: `queryInt({ min: 1, default: 0 })` used to make EVERY request
  // that omitted the parameter a 400, discovered only in production traffic.
  const { min, max, default: fallback } = options;
  if (min !== undefined) assertWholeNumber('queryInt: min', min);
  if (max !== undefined) assertWholeNumber('queryInt: max', max);
  if (min !== undefined && max !== undefined && min > max)
    throw new Error(
      `queryInt: min (${String(min)}) is greater than max (${String(max)})`,
    );
  if (fallback !== undefined) {
    assertWholeNumber('queryInt: default', fallback);
    if (Math.abs(fallback) > LARGEST_QUERY_INT)
      throw new Error(
        `queryInt: default ${String(fallback)} has more than 15 digits`,
      );
    if (min !== undefined && fallback < min)
      throw new Error(
        `queryInt: default ${String(fallback)} is below min ${String(min)}`,
      );
    if (max !== undefined && fallback > max)
      throw new Error(
        `queryInt: default ${String(fallback)} is above max ${String(max)}`,
      );
  }

  let range = z.number().int();
  if (min !== undefined) range = range.min(min);
  if (max !== undefined) range = range.max(max);
  // The regex bounds the string to 16 characters by construction — recorded so the schema policy audit does not call it unbounded.
  const parsed = markBoundedByConstruction(
    z.string().regex(DECIMAL_INTEGER, 'Expected a whole number'),
  )
    .transform((digits) => Number(digits) + 0) // `+ 0` turns -0 into 0: '-0' must not reach a handler as negative zero
    .pipe(range);
  // Zod 4 split Zod 3's `.default()` in two: `.default(v)` takes the OUTPUT type and SHORT-CIRCUITS the schema (the value is
  // returned as is), `.prefault(v)` takes the INPUT type and runs it through the schema. We want the second: an absent
  // parameter becomes the string form of the default and goes through the very same checks as a client-sent one.
  return fallback === undefined ? parsed : parsed.prefault(String(fallback));
}
