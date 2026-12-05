/**
 * Process-wide "we are draining" flag — HTTP spec §12.
 *
 * Set exactly once by `installGracefulShutdown()` the moment a termination signal arrives, BEFORE the listener is closed. Three
 * consumers react to it: `/health/ready` (answers 503 so the orchestrator stops routing here), the drain middleware (adds
 * `Connection: close` so keep-alive clients reconnect elsewhere instead of racing the socket sweep), and the metrics snapshot.
 * A plain module-level boolean on purpose — it must be readable from a hot path with no DI and no allocation.
 */
let draining = false;

export function markDraining(): void {
  draining = true;
}

/** `true` once graceful shutdown has begun. Safe to call from any layer (domains may stop accepting long-poll/SSE work on it). */
export function isShuttingDown(): boolean {
  return draining;
}

/** Test-only. Production code never un-drains a process. */
export function resetShutdownStateForTests(): void {
  draining = false;
}
