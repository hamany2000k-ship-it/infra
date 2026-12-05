/**
 * Metrics — Errors spec §19. No `getHealth()` here on purpose: this module has
 * no adapter, no network connection, nothing a health check could meaningfully
 * observe (§19, Anti-Pattern #10) — every input arrives already in-process.
 *
 * `errorsByCategory.unknown` is the number worth watching: it increments only
 * for §7's fourth, un-classified case — a rising count is a direct signal of a
 * real uncaught bug, not an expected client error.
 */
import { Injectable } from '@nestjs/common';
import type { ErrorCategory } from '../domain/app-error.js';

export interface ErrorsMetricsSnapshot {
  errorsTotal: number;
  errorsByCategory: Record<ErrorCategory | 'unknown', number>;
  errorsByCode: Record<string, number>;
  errorsByStatus: Record<number, number>;
  /** Times the mapper itself failed and fell back to a generic 500. Any value above 0 is a defect to fix. */
  mapperFailures: number;
  /** Error LOG LINES withheld by the per-key rate limit. The errors themselves are still counted exactly
   *  in the fields above — only the log line was dropped. */
  logsSuppressed: number;
  /** Errors whose `code` could not get its own `errorsByCode` entry (see `MAX_DISTINCT_CODES`) and were
   *  folded into `_OTHER`. Above 0 means the cap is too low for this application's code count. */
  codesOverflowed: number;
  /** Errors answered with a 5xx — a real failure the SERVER owns: every Unknown plus every known 5xx. The one number a
   *  "server error rate" alert wants without summing `errorsByStatus` buckets by hand. */
  serverErrors: number;
  /** Errors caught AFTER the response had started (a stream that failed half-way, a handler that threw after
   *  answering). The client could not be given an error body, so the connection was cut (or, if the response had
   *  already ended, left alone) — they are still counted above, but this says how many were unanswerable. */
  lateResponses: number;
  /** Times the reporter's own log / count / span step threw and was swallowed. Above 0 means error reporting is
   *  itself degraded — the one defect this module cannot report through its own channel. */
  reporterFailures: number;
}

export interface ErrorsMetricsCollector {
  record(
    category: ErrorCategory | 'unknown',
    status: number,
    code: string,
  ): void;
  /** Optional so that fakes written against the original port (`record` + `getMetricsSnapshot`) keep compiling;
   *  the real collector always implements both and the reporter calls them with `?.()`. */
  recordMapperFailure?(): void;
  recordLogSuppressed?(count?: number): void;
  recordLateResponse?(): void;
  recordReporterFailure?(): void;
  getMetricsSnapshot(): ErrorsMetricsSnapshot;
}

/** `errorsByCode` keys come from `AppError.code`, which a subclass controls — a code built from
 *  data (`\`NOT_FOUND_${entity}\``) would grow the map without bound. Past this many distinct
 *  codes, new ones are folded into one overflow bucket (and counted in `codesOverflowed`).
 *  Sized for a large multi-domain application: every domain adds its own codes, and 100 is reached by
 *  a handful of modules — after which NEW codes silently lose their own line. */
export const MAX_DISTINCT_CODES = 500;
export const OVERFLOW_CODE = '_OTHER';

@Injectable()
export class ErrorsMetricsCollectorService implements ErrorsMetricsCollector {
  private total = 0;
  private readonly byCategory: Record<ErrorCategory | 'unknown', number> = {
    domain: 0,
    validation: 0,
    infrastructure: 0,
    unknown: 0,
  };
  private readonly byCode = new Map<string, number>();
  private readonly byStatus = new Map<number, number>();
  private mapperFailures = 0;
  private logsSuppressed = 0;
  private codesOverflowed = 0;
  private serverErrors = 0;
  private lateResponses = 0;
  private reporterFailures = 0;

  record(
    category: ErrorCategory | 'unknown',
    status: number,
    code: string,
  ): void {
    this.total += 1;
    this.byCategory[category] += 1;
    const key =
      this.byCode.has(code) || this.byCode.size < MAX_DISTINCT_CODES
        ? code
        : OVERFLOW_CODE;
    if (key === OVERFLOW_CODE && code !== OVERFLOW_CODE)
      this.codesOverflowed += 1;
    this.byCode.set(key, (this.byCode.get(key) ?? 0) + 1);
    this.byStatus.set(status, (this.byStatus.get(status) ?? 0) + 1);
    if (status >= 500 || category === 'unknown') this.serverErrors += 1;
  }

  recordMapperFailure(): void {
    this.mapperFailures += 1;
  }

  recordLogSuppressed(count = 1): void {
    this.logsSuppressed += count;
  }

  recordLateResponse(): void {
    this.lateResponses += 1;
  }

  recordReporterFailure(): void {
    this.reporterFailures += 1;
  }

  getMetricsSnapshot(): ErrorsMetricsSnapshot {
    return {
      errorsTotal: this.total,
      errorsByCategory: { ...this.byCategory },
      errorsByCode: Object.fromEntries(this.byCode),
      errorsByStatus: Object.fromEntries(this.byStatus),
      mapperFailures: this.mapperFailures,
      logsSuppressed: this.logsSuppressed,
      codesOverflowed: this.codesOverflowed,
      serverErrors: this.serverErrors,
      lateResponses: this.lateResponses,
      reporterFailures: this.reporterFailures,
    };
  }
}
