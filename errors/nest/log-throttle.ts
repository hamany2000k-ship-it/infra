/**
 * A tiny per-key, fixed-window log limiter for the exception filters.
 *
 * WHY: the filter logs every caught exception (the one guaranteed logging call site). During a Redis/DB
 * outage that is thousands of identical ERROR lines per second, each with a stack and a cause chain — the
 * logging pipeline (and Sentry, which the Logger feeds from error/fatal) then amplifies the very incident the
 * logs are needed for. A scanner hammering random URLs does the same at INFO. Each key may log at most
 * `limit` lines per window; the rest are counted, and the number withheld is reported — on the next line that
 * gets through for the same key, or by `sweep()` once the key has gone quiet — so nothing is hidden silently.
 * The METRICS are never limited — `errorsByCode` etc. stay exact.
 *
 * BOUNDED, and bounded in a way an attacker cannot turn against it:
 *  - at most `maxKeys` distinct keys are tracked. A key that arrives when the table is full does NOT evict an
 *    older one (the first version did, FIFO — so a burst of distinct keys reset the very counters that were
 *    holding a flood back, and the flood came straight through). It shares ONE overflow bucket instead, with the
 *    same per-window limit, so the worst case is still `limit` lines per window for everything that did not fit;
 *  - an entry whose window has ended is dropped by `sweep()` (at most once per window), so the table recovers by
 *    itself after a storm of distinct keys instead of staying full forever.
 *
 * Keys are built from the outcome (channel, status, stable `code`, error class name / fingerprint), never from
 * request data.
 *
 * No clock import and no module state: the time source is a constructor argument (`performance.now` by
 * default), so tests drive it deterministically.
 */
import { performance } from 'node:perf_hooks';

interface Entry {
  windowStartMs: number;
  inWindow: number;
  suppressed: number;
}

export interface ThrottleDecision {
  readonly allowed: boolean;
  /** Lines withheld since the previous line that was allowed for this key. Meaningful when `allowed`. */
  readonly suppressedBefore: number;
}

/** A key whose window ended with lines withheld and no later line to report them on. */
export interface ThrottleSummary {
  readonly key: string;
  readonly suppressed: number;
}

/** The shared bucket for keys that did not fit in the table. */
export const OVERFLOW_KEY = '*overflow*';

export class LogThrottle {
  private readonly entries = new Map<string, Entry>();
  private nextSweepAtMs = 0;

  constructor(
    private readonly windowMs = 10_000,
    private readonly maxKeys = 256,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Number of tracked keys (the overflow bucket included). Exposed for tests and diagnostics. */
  get size(): number {
    return this.entries.size;
  }

  check(key: string, limit: number): ThrottleDecision {
    const t = this.now();
    let slot = key;
    let e = this.entries.get(slot);
    if (e === undefined && this.entries.size >= this.maxKeys) {
      slot = OVERFLOW_KEY; // table full: share one bucket, never evict a key that is holding a flood back
      e = this.entries.get(slot);
    }
    if (e === undefined) {
      this.entries.set(slot, { windowStartMs: t, inWindow: 1, suppressed: 0 });
      return { allowed: true, suppressedBefore: 0 };
    }
    if (t - e.windowStartMs >= this.windowMs) {
      const suppressedBefore = e.suppressed;
      e.windowStartMs = t;
      e.inWindow = 1;
      e.suppressed = 0;
      return { allowed: true, suppressedBefore };
    }
    if (e.inWindow < limit) {
      e.inWindow += 1;
      return { allowed: true, suppressedBefore: 0 };
    }
    e.suppressed += 1;
    return { allowed: false, suppressedBefore: 0 };
  }

  /**
   * Drops every entry whose window has ended and returns those that withheld lines (their count would otherwise
   * be reported only if the same key happened to fire again). Cheap to call on every event: it does real work at
   * most once per window, and O(1) otherwise.
   */
  sweep(): ThrottleSummary[] {
    const t = this.now();
    if (t < this.nextSweepAtMs) return [];
    this.nextSweepAtMs = t + this.windowMs;
    const summaries: ThrottleSummary[] = [];
    for (const [key, e] of this.entries) {
      if (t - e.windowStartMs < this.windowMs) continue;
      if (e.suppressed > 0) summaries.push({ key, suppressed: e.suppressed });
      this.entries.delete(key);
    }
    return summaries;
  }
}
