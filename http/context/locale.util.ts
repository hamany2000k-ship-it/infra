/**
 * Pure parsing/sanitizing helpers behind `RequestContext.locale` / `.clientVersion` — HTTP spec §9.
 *
 * Why this exists as its own file: both values arrive straight from the client (query string / headers) and end up in logs,
 * metrics labels and cache keys, so they are untrusted input. An attacker-controlled 8 KB "locale" is a log-injection and
 * cardinality problem, not a locale. Everything returned from here is either a short, well-formed value or `undefined`.
 */

/** Longest BCP-47 tag we accept (RFC 5646 recommends supporting at least 35 characters). */
export const MAX_LOCALE_LENGTH = 35;
/** Longest `clientVersion` we accept (e.g. `ios/3.4.1 (build 551)`). */
export const MAX_CLIENT_VERSION_LENGTH = 64;
/** Upper bound on language-ranges inspected in one `Accept-Language` header (the header itself can be ~8 KB). */
export const MAX_LANGUAGE_RANGES = 32;

/** Language[-subtag…]: `en`, `ar-EG`, `zh-Hant-TW`. Deliberately not the full RFC 5646 grammar — a plain, bounded shape. */
const LOCALE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$/;
/** Printable ASCII only: no CR/LF/control characters can reach a log line or header through this value. */
const PRINTABLE_ASCII_RE = /^[\u0020-\u007E]+$/;

/** A well-formed, bounded locale tag, or `undefined` (empty strings, junk, over-long values are all "absent"). */
export function sanitizeLocale(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  return v.length > 0 && v.length <= MAX_LOCALE_LENGTH && LOCALE_RE.test(v)
    ? v
    : undefined;
}

/** A printable-ASCII, bounded client version string, or `undefined`. Format is NOT enforced (apps use semver, build numbers, …). */
export function sanitizeClientVersion(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  return v.length > 0 &&
    v.length <= MAX_CLIENT_VERSION_LENGTH &&
    PRINTABLE_ASCII_RE.test(v)
    ? v
    : undefined;
}

/**
 * RFC 7231 §5.3.1 quality-value parsing — never throws on malformed input.
 *  - highest `q` wins; ties keep header order;
 *  - `*` means "no specific preference" and is ignored;
 *  - `q=0` means "NOT acceptable" (RFC 7231 §5.3.1) — such a range is never returned;
 *  - a malformed or out-of-range `q` — including an EMPTY one (`ar;q=`) — degrades to the default `1`. (`Number('')` is 0, which
 *    used to turn `ar;q=` into "not acceptable" and drop the tag: the opposite of what is documented here.)
 *  - at most {@link MAX_LANGUAGE_RANGES} ranges are inspected.
 */
export function parseAcceptLanguage(
  header: string | undefined,
): string | undefined {
  if (!header) return undefined;
  const candidates: Array<{ tag: string; q: number }> = [];
  const ranges = header.split(',', MAX_LANGUAGE_RANGES);
  for (const raw of ranges) {
    const [tagPart, ...params] = raw.trim().split(';');
    const tag = (tagPart ?? '').trim();
    if (!tag || tag === '*') continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split('=');
      if (key?.trim() === 'q') {
        const text = value?.trim();
        const parsed =
          text === undefined || text === '' ? Number.NaN : Number(text);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) q = parsed;
      }
    }
    if (q === 0) continue; // explicitly "not acceptable"
    candidates.push({ tag, q });
  }
  if (candidates.length === 0) return undefined;
  // Array.prototype.sort is stable (ES2019): equal q keeps the client's own order.
  candidates.sort((a, b) => b.q - a.q);
  return candidates[0]?.tag;
}
