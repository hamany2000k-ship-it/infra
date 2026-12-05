/**
 * tracing/tracing.state.ts — the shared, side-effect-free state of the Tracing
 * module: the observation singleton and a handle on the running SDK.
 *
 * Why this file exists: the bootstrap (tracing.start.ts) FILLS this state and
 * everything else (TracingModule, health, tests) only READS it. Before, the
 * module imported the bootstrap directly, so merely importing `tracing/` — in
 * a unit test, a script, the Logger's own imports — started the SDK as a side
 * effect. Now only the literal first import of main.ts does.
 */
import { TracingObservation } from './tracing.health.js';

/** The slice of `NodeSDK` the rest of the module needs. */
export interface ShutdownableSdk {
  shutdown(): Promise<void>;
}

export interface TracingRuntime {
  sdk: ShutdownableSdk | undefined;
  shutdownTimeoutMs: number;
  /** True once `module.register()` installed OTel's ESM loader hook. */
  loaderHookRegistered: boolean;
}

export const tracingObservation = new TracingObservation();

export const tracingRuntime: TracingRuntime = {
  sdk: undefined,
  shutdownTimeoutMs: 5_000,
  loaderHookRegistered: false,
};
