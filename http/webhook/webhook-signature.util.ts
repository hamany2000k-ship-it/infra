/**
 * Building blocks for `WebhookVerificationGuard` subclasses — HTTP spec §10.
 *
 * Every provider (Stripe, GitHub, Twilio, …) has its own signed-string format, but the primitives are always the same three:
 * an HMAC, a constant-time comparison, and a freshness window. They live here so each integration does not hand-roll them (a
 * `===` between two signatures is a timing side channel).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Lowercase-hex HMAC-SHA256 over the concatenation of `parts` (e.g. `timestamp`, `'.'`, `rawBody`). */
export function hmacSha256Hex(
  secret: string | Buffer,
  ...parts: Array<string | Buffer>
): string {
  const mac = createHmac('sha256', secret);
  for (const part of parts) mac.update(part);
  return mac.digest('hex');
}

const HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;

/**
 * Constant-time comparison of two hex strings. `false` (never a throw) for malformed hex or a length mismatch — a received
 * signature header is attacker-controlled and must not be able to crash or time the check.
 */
export function safeEqualHex(
  expectedHex: string,
  receivedHex: string,
): boolean {
  if (!HEX_RE.test(expectedHex) || !HEX_RE.test(receivedHex)) return false;
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(receivedHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Replay window: `true` iff the signed timestamp (UNIX seconds) is within `toleranceSeconds` of now, in either direction. */
export function isTimestampWithinTolerance(
  timestampSeconds: number,
  toleranceSeconds: number,
  nowMs: number = Date.now(),
): boolean {
  if (!Number.isFinite(timestampSeconds)) return false;
  return Math.abs(nowMs / 1000 - timestampSeconds) <= toleranceSeconds;
}
