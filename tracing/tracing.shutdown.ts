/**
 * tracing/tracing.shutdown.ts — bounded SDK shutdown (§15.2 step 2).
 *
 * `sdk.shutdown()` flushes the batch processor to the collector and can wait
 * for the full export timeout when the collector is down. Left unbounded it
 * overruns the orchestrator's grace period and the Logger — which flushes
 * LAST — never gets its turn. So the wait is capped, and the cap is part of
 * the application's close budget (`TRACING_SHUTDOWN_TIMEOUT_MS`).
 *
 * Never throws: Tracing is unconditionally non-critical (§10).
 *
 * IDEMPOTENT per SDK instance: Nest's `beforeApplicationShutdown` hook and a fatal-error path in
 * `main.ts` may both ask for the flush; a second `NodeSDK.shutdown()` is at best a warning and
 * at worst a second wait for a dead collector. Every caller shares the first call's promise.
 */
import { tracingRuntime, type ShutdownableSdk } from './tracing.state.js';

export type TracingShutdownResult = 'flushed' | 'timed-out' | 'skipped';

const inFlight = new WeakMap<ShutdownableSdk, Promise<TracingShutdownResult>>();

export function shutdownTracing(
  sdk: ShutdownableSdk | undefined = tracingRuntime.sdk,
  timeoutMs: number = tracingRuntime.shutdownTimeoutMs,
): Promise<TracingShutdownResult> {
  if (sdk === undefined) return Promise.resolve('skipped');
  let pending = inFlight.get(sdk);
  if (!pending) {
    pending = boundedShutdown(sdk, timeoutMs);
    inFlight.set(sdk, pending);
  }
  return pending;
}

async function boundedShutdown(
  sdk: ShutdownableSdk,
  timeoutMs: number,
): Promise<TracingShutdownResult> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), timeoutMs);
    timer.unref();
  });
  try {
    // shutdown() REJECTS when the final OTLP flush fails; that must never
    // break the shutdown order.
    const flush = sdk.shutdown().then(
      () => 'flushed' as const,
      () => 'flushed' as const,
    );
    return await Promise.race([flush, cap]);
  } catch {
    return 'flushed';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
