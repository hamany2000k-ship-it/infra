/**
 * The Zod-error CONTRACT — recognise a `ZodError` and describe it without leaking the input that caused it.
 *
 * Validation throws a raw `ZodError` (§8) and never catches it. Whoever DOES catch one outside the HTTP request cycle
 * (a Queue consumer deciding "dead-letter, do not retry", an Idempotency key deciding "release") needs exactly two things,
 * and three modules had each written their own private copy: recognise the error, and log it safely. This is the one
 * authoritative copy (principle 11 — single ownership): Validation owns Zod, so it owns the contract on Zod's error.
 * Modules ABOVE Validation (Queue, Idempotency, Events, Realtime…) may import it; same-layer siblings (Errors) may not
 * and keep their own — this module imports nobody either way (§2).
 *
 * WHY structural and not `instanceof ZodError`: a duplicated `zod` package (two copies in `node_modules`), an error
 * built by `zod/mini` or `zod/v4/core` (their `$ZodError` is NOT an `instanceof` the classic `ZodError`) or a Zod 3 error
 * makes `instanceof` silently false, and the failure would be filed as an Unknown 500 and retried forever. A `name` of
 * `'ZodError'` (classic Zod 3 and 4) or `'$ZodError'` (Zod 4 core/mini) plus an `issues` array identifies all of them.
 *
 * WHY a summary and not `error.message`: `ZodError.message` is the JSON of every issue, and an issue can carry request
 * data. Zod 3 echoed the RECEIVED value for enum/literal mismatches; Zod 4 does not, but it echoes the client-chosen KEY
 * NAMES of an `unrecognized_keys` / record `invalid_key` issue — a request with one 90,000-character key produced a
 * 180,130-character message (verified on Zod 4.6.7). Logging it writes request data (patient data, in a clinic platform)
 * into the log pipeline. `summarizeZodIssues` emits `path:code` only.
 *
 * Pure functions: no logging, no I/O, no clock, nothing caught.
 */

/** The structural shape of a Zod error — what `isZodErrorLike` proves and nothing more. */
export interface ZodErrorLike {
  readonly name: 'ZodError' | '$ZodError';
  readonly issues: ReadonlyArray<{
    readonly path?: unknown;
    readonly code?: unknown;
  }>;
}

/** True for a `ZodError` of ANY Zod copy, flavour or major version (Zod 3, Zod 4 classic/mini/core, a duplicated package). */
export function isZodErrorLike(error: unknown): error is ZodErrorLike {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; issues?: unknown };
  return (
    (candidate.name === 'ZodError' || candidate.name === '$ZodError') &&
    Array.isArray(candidate.issues)
  );
}

/**
 * At most `max` entries of the form `path:code` — `items.[].id:invalid_string`, `(root):invalid_type`. Array indexes
 * collapse to `[]` (an index is request-controlled and unbounded, so it would explode log cardinality), and each path
 * segment and code is clipped to 40 characters. Never contains a received value or a message.
 */
export function summarizeZodIssues(error: ZodErrorLike, max = 20): string[] {
  return error.issues.slice(0, max).map((issue) => {
    const path = Array.isArray(issue.path)
      ? issue.path
          .map((segment: unknown) =>
            typeof segment === 'number' ? '[]' : String(segment).slice(0, 40),
          )
          .join('.')
      : '';
    const code =
      typeof issue.code === 'string' ? issue.code.slice(0, 40) : 'invalid';
    return `${path === '' ? '(root)' : path}:${code}`;
  });
}
