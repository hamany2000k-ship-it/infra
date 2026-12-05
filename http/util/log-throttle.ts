/**
 * Fixed-window log throttle for the HTTP module's own warning lines — the same policy Errors applies to error lines (F-03:
 * a bounded number of lines per window, and the first line after a burst says how many were swallowed).
 *
 * Why HTTP needs its own: when a dependency stalls, EVERY in-flight request times out within the same few seconds, and one
 * warning per request would drown the log pipeline exactly when it is needed. Counters (`http_request_timeouts_total`) are never
 * throttled — only the log line is.
 *
 * Known duplication (see Errors' ERRORS_HARDENING_CHANGES.md): Errors, Cache and Database each carry a similar small limiter.
 * HTTP and Errors are Layer 1 siblings and may not import one another, and `shared/` is documented for Layer 2/3 only, so this
 * stays a local ~20-line helper until a Layer-1-importable home for it is decided.
 */
export interface LogThrottleOptions {
  /** Lines allowed per window. */
  maxPerWindow: number;
  windowMs: number;
  /** Test hook. */
  now?: () => number;
}

export interface LogThrottleDecision {
  /** `true` → write the line. */
  allow: boolean;
  /** Lines swallowed since the previous written line. Non-zero only on the first line after a burst. */
  suppressedSincePrevious: number;
}

export interface LogThrottle {
  next(): LogThrottleDecision;
}

export function createLogThrottle(options: LogThrottleOptions): LogThrottle {
  const now = options.now ?? Date.now;
  let windowStart = Number.NEGATIVE_INFINITY;
  let inWindow = 0;
  let suppressed = 0;

  return {
    next(): LogThrottleDecision {
      const t = now();
      if (t - windowStart >= options.windowMs) {
        windowStart = t;
        inWindow = 0;
      }
      inWindow += 1;
      if (inWindow > options.maxPerWindow) {
        suppressed += 1;
        return { allow: false, suppressedSincePrevious: 0 };
      }
      const carried = suppressed;
      suppressed = 0;
      return { allow: true, suppressedSincePrevious: carried };
    },
  };
}
