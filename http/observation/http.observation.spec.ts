import {
  markDraining,
  resetShutdownStateForTests,
} from '../shutdown/shutdown-state.js';
import {
  getHttpMetricsSnapshot,
  recordObserverFailure,
  recordRequestTimeout,
  recordUpgradedSocketClosed,
  resetHttpMetricsForTests,
} from './http.observation.js';

describe('getHttpMetricsSnapshot()', () => {
  beforeEach(() => {
    resetHttpMetricsForTests();
    resetShutdownStateForTests();
  });
  afterEach(() => {
    resetHttpMetricsForTests();
    resetShutdownStateForTests();
  });

  it('starts at zero and not draining', () => {
    expect(getHttpMetricsSnapshot()).toEqual({
      http_request_timeouts_total: 0,
      http_request_timeouts_after_headers_total: 0,
      http_observer_failures_total: 0,
      http_shutdown_upgraded_closed_total: 0,
      http_shutting_down: 0,
    });
  });

  it('counts the after-headers subset separately — and it is a SUBSET of the total', () => {
    recordRequestTimeout();
    recordRequestTimeout(true);
    recordRequestTimeout(true);
    const s = getHttpMetricsSnapshot();
    expect(s.http_request_timeouts_total).toBe(3);
    expect(s.http_request_timeouts_after_headers_total).toBe(2);
  });

  it('counts swallowed observer failures and upgraded sockets closed by shutdown', () => {
    recordObserverFailure();
    recordUpgradedSocketClosed();
    recordUpgradedSocketClosed();
    const s = getHttpMetricsSnapshot();
    expect(s.http_observer_failures_total).toBe(1);
    expect(s.http_shutdown_upgraded_closed_total).toBe(2);
  });

  it('reset clears every counter, so one test cannot leak into the next', () => {
    recordRequestTimeout(true);
    recordObserverFailure();
    recordUpgradedSocketClosed();
    resetHttpMetricsForTests();
    expect(Object.values(getHttpMetricsSnapshot()).every((v) => v === 0)).toBe(
      true,
    );
  });

  it('counts request timeouts', () => {
    recordRequestTimeout();
    recordRequestTimeout();
    expect(getHttpMetricsSnapshot().http_request_timeouts_total).toBe(2);
  });

  it('reports draining as 1', () => {
    markDraining();
    expect(getHttpMetricsSnapshot().http_shutting_down).toBe(1);
  });
});
