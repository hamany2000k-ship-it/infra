/**
 * A short, stable identity for a caught exception — used ONLY to key the log rate limit.
 *
 * Why not just the class name: every un-classified failure is an `Error` / `TypeError` mapped to `500 INTERNAL_ERROR`,
 * so "channel|status|code|name" is ONE key for all of them. One noisy bug (a null dereference on a hot path) then
 * spends the whole ERROR budget, and a different, brand-new bug that starts a minute later is withheld behind it —
 * the opposite of what an on-call needs. Name + normalized message + the throw site tells them apart, while two
 * occurrences of the SAME bug (same site, a different id in the message) still share a key.
 *
 * Bounded by construction: ≤ ~330 characters, and the rate limiter caps how many distinct keys it tracks anyway.
 * Never throws — a hostile exception (a throwing `message` getter) degrades to a constant.
 */
const MAX_MESSAGE_CHARS = 100;
const MAX_FRAME_CHARS = 160;

const UUID =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_LITERAL = /\b0x[0-9a-f]+\b/gi;
const DIGITS = /\d+/g;

/** `Cannot read properties of undefined (reading 'id') of row 4821` → `Cannot read properties of undefined (reading 'id') of row #` */
function normalize(message: string): string {
  return message
    .replace(UUID, '#')
    .replace(HEX_LITERAL, '#')
    .replace(DIGITS, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MESSAGE_CHARS);
}

/** The first stack line that names a location — where it was thrown, not the frames above it. */
function throwSite(stack: unknown): string {
  if (typeof stack !== 'string') return '';
  for (const line of stack.split('\n', 12)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('at ')) return trimmed.slice(0, MAX_FRAME_CHARS);
  }
  return '';
}

export function fingerprintOf(exception: unknown): string {
  try {
    if (!(exception instanceof Error)) return typeof exception;
    return `${exception.name}|${normalize(String(exception.message))}|${throwSite(exception.stack)}`;
  } catch {
    return 'unfingerprintable';
  }
}
