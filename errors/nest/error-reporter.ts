/**
 * `ErrorReporter` — the ONE place that reports a caught exception (log + metrics), shared by the HTTP and WS
 * filters so the two can never drift apart (Anti-Pattern #5 applied to reporting; before this class each filter
 * carried its own copy of the log-then-record sequence and its own try/catch).
 *
 * ONE INSTANCE PER APPLICATION (the `ERROR_REPORTER` provider): the log rate limit is state, and a filter is
 * instantiated once per `@UseFilters(...)` site — a gateway class, a controller — so a reporter built inside the
 * filter gave every site its own budget, and an outage hitting twenty gateways logged twenty times the lines the
 * limit promises. Filters take the shared reporter by injection and only fall back to a private one when
 * constructed by hand.
 *
 *   1. LOG — through `logCaughtException` (level follows the outcome) behind a per-key rate limit, so an
 *      outage cannot turn into a log flood. Withheld lines are counted (`logsSuppressed`) and the number is
 *      reported on the next line for that key, or — once the key goes quiet — by a one-line summary.
 *   2. COUNT — `metrics.record(...)`, always, exactly: the rate limit never touches the counters.
 *   3. TRACE — a server-side failure (5xx / Unknown) marks the active span failed, with the exception recorded on it
 *      (Tracing's `recordSpanError`), so the trace shows what broke and not just a red 5xx.
 *   4. MAPPER FAILURE — if the mapper fell back to its generic 500 (`mapped.mapperFailure`), say so: one
 *      rate-limited ERROR line with the mapper's own error as the cause, and `mapperFailures++`.
 *
 * Never throws: it runs inside an exception filter, where a throw would replace the error being reported. A step
 * that fails is swallowed AND counted (`reporterFailures`), so a broken reporter is visible instead of silent.
 */
import type { ILogger } from '../../logger/index.js';
import { recordSpanError } from '../../tracing/index.js';
import type { MappedError } from '../mapping/error-mapper.port.js';
import type { ErrorsMetricsCollector } from '../metrics/errors.metrics.js';
import { fingerprintOf } from './exception-fingerprint.js';
import { logCaughtException, type ReportChannel } from './exception-logging.js';
import { LogThrottle } from './log-throttle.js';

/** Lines per key per window. Server-side failures get the most room (they are the lines an on-call needs),
 *  client errors the least. At the 10 s window an ERROR key logs ≤ 5 lines/s however hard the outage hits. */
const LIMIT_ERROR = 50;
const LIMIT_WARN = 20;
const LIMIT_INFO = 20;
const LIMIT_MAPPER_FAILURE = 5;
/** Summaries per sweep: bounds the work (and the lines) when a storm of distinct keys goes quiet all at once. */
const MAX_SUMMARIES_PER_SWEEP = 10;

export interface ErrorReporterOptions {
  readonly throttle?: LogThrottle;
  /** Marks the active trace span as failed (default: Tracing's `recordSpanError`). Injectable so a test can observe it. */
  readonly recordSpanError?: (error: unknown) => void;
}

export class ErrorReporter {
  private readonly throttle: LogThrottle;
  private readonly recordSpanError: (error: unknown) => void;

  constructor(
    private readonly logger: ILogger,
    private readonly metrics: ErrorsMetricsCollector,
    options: ErrorReporterOptions = {},
  ) {
    this.throttle = options.throttle ?? new LogThrottle();
    this.recordSpanError = options.recordSpanError ?? recordSpanError;
  }

  report(
    exception: unknown,
    mapped: MappedError,
    channel: ReportChannel = 'http',
  ): void {
    this.step(() => this.log(exception, mapped, channel));
    this.step(() =>
      this.metrics.record(mapped.category, mapped.status, mapped.body.code),
    ); // §19
    this.step(() => this.markSpan(exception, mapped));
    if (mapped.mapperFailure !== undefined)
      this.reportMapperFailure(exception, mapped, channel);
    // LAST, so that a key that is firing again has already reported its withheld count on its own line (and been
    // given a fresh window) — the sweep then only finds the keys that went quiet.
    this.step(() => this.reportSuppressed());
  }

  /**
   * The response had already started (or ended) when the error arrived, so the client could not be given a body. Counted in
   * `lateResponses`. When `exception` is given — it is the CAUSE of a late outcome, not an error the client saw (a handler that
   * finished or failed after the timeout middleware had already answered) — it is also logged ONCE per kind at WARN, rate-limited.
   * It is deliberately NOT counted as an error, NOT marked on the span and NOT treated as an Unknown bug: the timeout is the
   * incident, and a second "real bug" signal for the same request would pollute `errorsByCategory.unknown` exactly while a
   * dependency stalls, when that number matters most.
   */
  lateResponse(exception?: unknown): void {
    this.step(() => this.metrics.recordLateResponse?.());
    if (exception === undefined) return;
    this.step(() => {
      const name =
        exception instanceof Error ? exception.name : typeof exception;
      const decision = this.throttle.check(
        `http|late-completion|${name}`,
        LIMIT_WARN,
      );
      if (!decision.allowed) {
        this.step(() => this.metrics.recordLogSuppressed?.());
        return;
      }
      this.logger.warn('Request finished after its response was already sent', {
        errorName: name,
        ...(decision.suppressedBefore > 0
          ? { suppressedSincePrevious: decision.suppressedBefore }
          : {}),
      });
    });
  }

  private log(
    exception: unknown,
    mapped: MappedError,
    channel: ReportChannel,
  ): void {
    const serverSide = mapped.category === 'unknown' || mapped.status >= 500;
    // Server-side failures are keyed by WHERE they were thrown, not only by class: every un-classified bug is the same
    // `500 INTERNAL_ERROR` / `Error`, and one noisy bug must not spend the budget of a different, newer one.
    const identity = serverSide
      ? fingerprintOf(exception)
      : exception instanceof Error
        ? exception.name
        : typeof exception;
    const key = `${channel}|${mapped.category}|${mapped.status}|${mapped.body.code}|${identity}`;
    const limit = serverSide
      ? LIMIT_ERROR
      : mapped.status === 401 || mapped.status === 403 || mapped.status === 429
        ? LIMIT_WARN
        : LIMIT_INFO;
    const decision = this.throttle.check(key, limit);
    if (!decision.allowed) {
      this.step(() => this.metrics.recordLogSuppressed?.());
      return;
    }
    logCaughtException(
      this.logger,
      exception,
      mapped,
      channel,
      decision.suppressedBefore,
    );
  }

  /** Keys that withheld lines and then went quiet would never report the count on their own line — say it once. */
  private reportSuppressed(): void {
    const summaries = this.throttle.sweep();
    for (const { key, suppressed } of summaries.slice(
      0,
      MAX_SUMMARIES_PER_SWEEP,
    )) {
      this.logger.warn('Log lines were withheld by the rate limit', {
        key,
        suppressed,
      });
    }
    const omitted = summaries.length - MAX_SUMMARIES_PER_SWEEP;
    if (omitted > 0)
      this.logger.warn('More log lines were withheld by the rate limit', {
        keys: omitted,
      });
  }

  /** Server-side failures only (5xx / Unknown): a 404 or a validation error is the client's mistake, not a failed
   *  operation, and flagging those would paint every scanner probe red in the trace backend. NOT rate-limited — it
   *  adds an event to a span that already exists and costs no I/O of its own. */
  private markSpan(exception: unknown, mapped: MappedError): void {
    if (mapped.category !== 'unknown' && mapped.status < 500) return;
    this.recordSpanError(exception);
  }

  private reportMapperFailure(
    exception: unknown,
    mapped: MappedError,
    channel: ReportChannel,
  ): void {
    this.step(() => this.metrics.recordMapperFailure?.());
    this.step(() => {
      const decision = this.throttle.check(
        `${channel}|mapper-failure`,
        LIMIT_MAPPER_FAILURE,
      );
      if (!decision.allowed) return;
      this.logger.error(
        'Error mapper failed — responded with a generic 500',
        mapped.mapperFailure,
        {
          channel,
          originalError:
            exception instanceof Error ? exception.name : typeof exception,
          ...(decision.suppressedBefore > 0
            ? { suppressedSincePrevious: decision.suppressedBefore }
            : {}),
        },
      );
    });
  }

  /** Runs one reporting step; a throw is swallowed (reporting must never break error handling) and COUNTED. */
  private step(fn: () => void): void {
    try {
      fn();
    } catch {
      try {
        this.metrics.recordReporterFailure?.();
      } catch {
        /* the counter itself is broken — nothing further to try */
      }
    }
  }
}
