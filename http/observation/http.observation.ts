/**
 * Minimal pull-style metrics for the HTTP module — same convention as `getResilienceMetricsSnapshot()`: a plain function the
 * app's metrics exporter calls, so HTTP stays free of any metrics-library dependency.
 *
 * Deliberately small. Request rate / duration / in-flight / event-loop lag are Resilience's (`resilience_in_flight_requests`,
 * `resilience_event_loop_delay_ms`) and Errors' (`errorsByCategory`) to own; this only counts what ONLY the HTTP layer can see.
 *
 * NOTE for dashboards: a request cut by the timeout middleware is answered by raw Express middleware, OUTSIDE Nest's exception
 * filter, so it never reaches Errors' counters (`errorsTotal` stays flat while every request times out). `http_request_timeouts_total`
 * is therefore the number a "requests are timing out" alert must use; it is not a subset of anything Errors reports.
 */
import { isShuttingDown } from '../shutdown/shutdown-state.js';

let requestTimeouts = 0;
let timeoutsAfterHeaders = 0;
let observerFailures = 0;
let upgradedSocketsClosed = 0;

export interface HttpMetricsSnapshot {
  /** Requests cut by the request-timeout middleware since process start — answered 503, or (when the response had already
   *  started) disconnected: see `http_request_timeouts_after_headers_total`. */
  http_request_timeouts_total: number;
  /** The subset of the above that had ALREADY sent response headers: no status can be sent any more, so the socket was destroyed.
   *  A stalled streaming handler or a slow reader shows up here. */
  http_request_timeouts_after_headers_total: number;
  /** Times an observer callback (timeout logging, …) threw and was swallowed. Above 0 means HTTP's own reporting is degraded. */
  http_observer_failures_total: number;
  /** Upgraded (WebSocket) connections closed by graceful shutdown. */
  http_shutdown_upgraded_closed_total: number;
  /** 1 while graceful shutdown is draining, else 0. */
  http_shutting_down: 0 | 1;
}

export function recordRequestTimeout(afterHeaders = false): void {
  requestTimeouts += 1;
  if (afterHeaders) timeoutsAfterHeaders += 1;
}

export function recordObserverFailure(): void {
  observerFailures += 1;
}

export function recordUpgradedSocketClosed(): void {
  upgradedSocketsClosed += 1;
}

export function getHttpMetricsSnapshot(): HttpMetricsSnapshot {
  return {
    http_request_timeouts_total: requestTimeouts,
    http_request_timeouts_after_headers_total: timeoutsAfterHeaders,
    http_observer_failures_total: observerFailures,
    http_shutdown_upgraded_closed_total: upgradedSocketsClosed,
    http_shutting_down: isShuttingDown() ? 1 : 0,
  };
}

/** Test-only. */
export function resetHttpMetricsForTests(): void {
  requestTimeouts = 0;
  timeoutsAfterHeaders = 0;
  observerFailures = 0;
  upgradedSocketsClosed = 0;
}
