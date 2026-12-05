/**
 * Input-shape primitives — Validation spec §3 (mechanism, not business shape), §7 (shape/format only) and
 * architecture principle 18 (every unbounded collection has an explicit capacity and a defined overflow behaviour).
 *
 * Four primitives that every domain would otherwise rewrite — each one a place where the obvious Zod spelling is
 * WRONG for a public input (all four verified against the real Nest + Express + Errors stack, see the guide's E-V13…E-V16):
 *
 *  - `boundedArray(item, max)` — `z.array(Item).max(100)` still parses EVERY element and builds an issue for each
 *    invalid one before it reports `too_big`: a 1 MB body of ~47,000 invalid items stalled the event loop for ~0.66 s
 *    (0.78 s with no `.max()` at all). Here a cheap `z.array(z.unknown()).max(n)` runs first and the element schema is
 *    never touched when the array is too long (~59 ms for the same body). Output type and error paths are unchanged.
 *  - `isoDate()` / `isoDateTime()` — `z.coerce.date()` is `new Date(value)`: `null` becomes 1970-01-01, `true` becomes
 *    1970-01-01T00:00:00.001Z, `'1'` becomes 2001-01-01 and `'2026-02-31'` silently becomes March 3. These accept ISO 8601
 *    ONLY — a time must carry an explicit `Z` or offset, the calendar day must exist, and the year must lie inside a
 *    range the database can store (PostgreSQL has no year 0 — default 1900–2200, overridable). The same rule as the API
 *    Infrastructure module's filter coercion, so a body and a filter never disagree about what a date is.
 *  - `text({ max })` — `z.string()` accepts NUL and every other control character. PostgreSQL cannot store NUL in text
 *    (the write fails at the database, a 500), and CR/LF inside a logged value forges log lines. This REJECTS them — C0
 *    AND C1 controls (incl. U+0085 NEL), U+2028/U+2029, a lone UTF-16 surrogate, and by default the invisible /
 *    bidi-override characters used for display spoofing — and never strips or rewrites anything (§7 — Validation ≠
 *    sanitization). Unicode normalisation, HTML and URL handling are Security's (architecture §3 module 6), not here.
 *
 * Zero dependencies beyond `zod` (§2). No clock is read: `isoDate*()` only PARSE the string they are given (principle 20).
 * No `.parse()` / `try`/`catch` / `.trim()` / `.replace()` anywhere in here — `boundary.spec.ts` enforces all of it.
 */
import { z } from 'zod';

// ── construction-time guards ──────────────────────────────────────────────────────────────────────────────────────

/** Throws at MODULE LOAD (when the schema is declared), never on the first request — a misconfigured schema must fail the boot. */
export function assertWholeNumber(
  what: string,
  value: number,
  atLeast?: number,
): void {
  if (!Number.isInteger(value) || (atLeast !== undefined && value < atLeast))
    throw new Error(
      `${what} must be a whole number${atLeast !== undefined ? ` >= ${String(atLeast)}` : ''}, got ${String(value)}`,
    );
}

// ── "bounded by construction" marker (read by testing/schema-policy-audit.ts) ─────────────────────────────────────

/** A string schema whose length is bounded by the SHAPE it accepts (a fixed-width regex) rather than by a `max` check. */
const boundedByConstruction = new WeakSet<object>();

/** Internal — marks a string schema as length-bounded by its own regex. Not exported from `index.ts`. */
export function markBoundedByConstruction<T extends object>(schema: T): T {
  boundedByConstruction.add(schema);
  return schema;
}

/** Internal — true when `markBoundedByConstruction` was applied to exactly this schema instance. */
export function isBoundedByConstruction(schema: unknown): boolean {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    boundedByConstruction.has(schema)
  );
}

// ── boundedArray ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * An array of at most `max` elements, each validated by `item`. An array longer than `max` is rejected with ONE
 * `too_big` issue on the array's own path, before any element is examined.
 *
 * Typed as `ZodType<Output<item>[], Input<item>[]>` so `z.output` AND `z.input` keep the element types (a bare
 * `.pipe()` would type the input as `unknown[]`). The runtime shape — `ZodPipe(ZodArray(ZodUnknown).max(n),
 * ZodArray(item))` — is what `schema-policy-audit` recognises.
 */
export function boundedArray<T extends z.ZodType>(
  item: T,
  max: number,
): z.ZodType<Array<z.output<T>>, Array<z.input<T>>> {
  assertWholeNumber('boundedArray: max', max, 0);
  return z
    .array(z.unknown())
    .max(max)
    .pipe(z.array(item)) as unknown as z.ZodType<
    Array<z.output<T>>,
    Array<z.input<T>>
  >;
}

// ── isoDate / isoDateTime ─────────────────────────────────────────────────────────────────────────────────────────

const ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/**
 * The years a stored date may fall in. PostgreSQL has no year 0 (and a `0000-01-01` input is a 500 at the INSERT, the
 * very failure class this module removes for NUL), and a year like 9999 or 275760 is a typo, not a date. The default
 * is deliberately wide; a schema that needs a narrower window (a birth date) passes its own.
 */
export interface YearRange {
  readonly minYear?: number;
  readonly maxYear?: number;
}

export const DEFAULT_MIN_YEAR = 1900;
export const DEFAULT_MAX_YEAR = 2200;

function resolveYearRange(
  what: string,
  range: YearRange,
): { min: number; max: number } {
  const min = range.minYear ?? DEFAULT_MIN_YEAR;
  const max = range.maxYear ?? DEFAULT_MAX_YEAR;
  assertWholeNumber(`${what}: minYear`, min, 1);
  assertWholeNumber(`${what}: maxYear`, max, 1);
  if (min > max)
    throw new Error(
      `${what}: minYear (${String(min)}) is greater than maxYear (${String(max)})`,
    );
  return { min, max };
}

/** The UTC midnight of `value` when that calendar day EXISTS (2024-02-29 yes, 2026-02-31 no), else `undefined`. */
function utcCalendarDay(value: string): Date | undefined {
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value
    ? undefined
    : day;
}

/**
 * A calendar date, `YYYY-MM-DD` exactly. Output: a `Date` at 00:00:00 UTC of that day (the value API Infrastructure's
 * filter coercion produces for a date-only input). Rejected: `null`, numbers, `'2026-2-3'`, `'2026-13-01'`, a day that
 * does not exist (`'2026-02-31'`, `'2025-02-29'`), a year outside `[minYear, maxYear]` (default 1900–2200) and any
 * string carrying a time.
 *
 * A birth date has no instant or time zone: store it in a `DATE` column (Prisma `@db.Date`) and read it back in UTC.
 */
export function isoDate(range: YearRange = {}) {
  const { min, max } = resolveYearRange('isoDate', range);
  return markBoundedByConstruction(
    z.string().regex(ISO_DATE, 'Expected a date as YYYY-MM-DD'),
  ).transform((value, ctx) => {
    const day = utcCalendarDay(value);
    if (day === undefined) {
      ctx.addIssue({ code: 'custom', message: 'Not a real calendar date' });
      return z.NEVER;
    }
    const year = day.getUTCFullYear();
    if (year < min || year > max) {
      ctx.addIssue({
        code: 'custom',
        message: `Year must be between ${String(min)} and ${String(max)}`,
      });
      return z.NEVER;
    }
    return day;
  });
}

/**
 * An instant: ISO 8601 date-time with an EXPLICIT zone (`Z` or `±hh:mm`). Output: a `Date`. A time without a zone
 * (`'2026-10-25T10:00:00'`) is rejected — it would be interpreted in the SERVER's time zone, which is a bug, not an input.
 * Rejected: `null`, `true`, `0`, `'1'`, `''`, date-only strings, `'2026-02-31T10:00:00Z'`, `'+0530'` (no colon) and a year
 * outside `[minYear, maxYear]` (default 1900–2200).
 *
 * Fractional seconds: ANY number of digits is accepted (Python's `isoformat()` sends 6, .NET sends 7) and the result is
 * truncated to the millisecond a JavaScript `Date` can hold — documented, not rejected, because refusing a well-formed
 * timestamp from a mainstream client is a worse failure than a sub-millisecond rounding.
 */
export function isoDateTime(range: YearRange = {}) {
  const { min, max } = resolveYearRange('isoDateTime', range);
  return z.iso
    .datetime({
      offset: true,
      error: 'Expected an ISO 8601 date-time with a Z or UTC offset',
    })
    .max(64)
    .transform((value, ctx) => {
      const instant = new Date(value);
      if (Number.isNaN(instant.getTime())) {
        ctx.addIssue({ code: 'custom', message: 'Not a real instant' });
        return z.NEVER;
      }
      const year = instant.getUTCFullYear();
      if (year < min || year > max) {
        ctx.addIssue({
          code: 'custom',
          message: `Year must be between ${String(min)} and ${String(max)}`,
        });
        return z.NEVER;
      }
      return instant;
    });
}

// ── text ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// Rejected in EVERY text: C0 controls (U+0000–U+001F), DEL, C1 controls (U+0080–U+009F — U+0085 NEL is a line break to
// some log viewers), LINE/PARAGRAPH SEPARATOR (U+2028/U+2029). A multi-line field keeps TAB, LF and CR.
// eslint-disable-next-line no-control-regex
const SINGLE_LINE = /^[^\u0000-\u001F\u007F-\u009F\u2028\u2029]*$/u;
const MULTI_LINE =
  // eslint-disable-next-line no-control-regex
  /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]*$/u;

// Invisible and bidi-override characters used for display spoofing ("Trojan Source", look-alike names): ZERO WIDTH SPACE,
// WORD JOINER and the invisible operators U+2060–U+2064, the bidi EMBEDDING/OVERRIDE/ISOLATE controls U+202A–U+202E and
// U+2066–U+2069, and the BOM / ZERO WIDTH NO-BREAK SPACE U+FEFF. Deliberately NOT rejected: ZWJ/ZWNJ (U+200D/U+200C —
// required by Persian/Indic scripts and by emoji sequences such as the health-worker emoji) and LRM/RLM/ALM
// (U+200E/U+200F/U+061C — routine in Arabic text mixed with Latin digits). Opt in with `allowFormatCharacters`.
const SPOOFING_FORMAT =
  /^[^\u200B\u2060-\u2064\u202A-\u202E\u2066-\u2069\uFEFF]*$/u;

// A lone (unpaired) UTF-16 surrogate: invalid Unicode that breaks UTF-8 encoders downstream. In `u` mode a valid
// surrogate PAIR is one astral code point, so `\p{Cs}` matches only the broken ones. (Same result as the ES2024
// `String.prototype.isWellFormed()` without needing its type lib.)
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * A string with a REQUIRED length cap that contains no control characters. `multiline: true` additionally allows TAB,
 * LF and CR (a free-text note); a name, title or code must stay single-line (the default).
 *
 * Always rejected: C0/C1 controls, U+2028/U+2029 and lone surrogates. Rejected unless `allowFormatCharacters: true`: the
 * invisible and bidi-override characters listed above. `max` counts UTF-16 code units (JavaScript `.length`).
 *
 * Rejects, never rewrites: the value you receive is byte-for-byte the value that was sent (§7).
 */
export function text(options: {
  max: number;
  min?: number;
  multiline?: boolean;
  allowFormatCharacters?: boolean;
}) {
  assertWholeNumber('text: max', options.max, 1);
  if (options.min !== undefined) {
    assertWholeNumber('text: min', options.min, 0);
    if (options.min > options.max)
      throw new Error(
        `text: min (${String(options.min)}) is greater than max (${String(options.max)})`,
      );
  }
  const sized = z.string().max(options.max);
  const withMin = options.min === undefined ? sized : sized.min(options.min);
  const controls = withMin
    .regex(
      options.multiline === true ? MULTI_LINE : SINGLE_LINE,
      'Must not contain control characters',
    )
    .refine(
      (value) => !LONE_SURROGATE.test(value),
      'Must be well-formed Unicode text',
    );
  return options.allowFormatCharacters === true
    ? controls
    : controls.regex(
        SPOOFING_FORMAT,
        'Must not contain invisible or bidirectional-override characters',
      );
}
