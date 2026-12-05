/**
 * Tiny, dependency-free header/query helpers shared by the HTTP module's middleware (one copy instead of one per file).
 */

/** First value of a header that Node may deliver as `string | string[]`. */
export function firstHeaderValue(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** First value of a query-string entry (`?a=1&a=2` → `'1'`); objects (`?a[b]=1`) and anything non-string → `undefined`. */
export function firstQueryValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** Path part of a request URL, without the query string (never log the query — it may carry PII/tokens). */
export function pathOnly(url: string | undefined): string {
  if (url === undefined) return '/';
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}
