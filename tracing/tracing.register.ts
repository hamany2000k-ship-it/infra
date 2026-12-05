/**
 * tracing/tracing.register.ts — preload for ESM applications:
 *
 *   node --import ./dist/infrastructure/tracing/tracing.register.js dist/main.js
 *
 * In an ESM app, "import the SDK first" is NOT enough to patch libraries that
 * are themselves loaded through ESM `import`: OpenTelemetry needs its
 * import-in-the-middle loader hook registered BEFORE those libraries load.
 * Without it the SDK starts, health reports `sdkInitialized: true`, and HTTP /
 * Redis spans are simply missing — a silent failure. This file registers the
 * hook, then starts tracing.
 *
 * Failure to register the hook is non-fatal (§10): tracing still starts, and
 * tracing.start.ts reports the partial coverage.
 */
import { register } from 'node:module';
import { tracingRuntime } from './tracing.state.js';

try {
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  tracingRuntime.loaderHookRegistered = true;
} catch (err) {
  process.stderr.write(
    `[tracing] could not register the OpenTelemetry ESM loader hook: ${(err as Error).message}\n`,
  );
}

await import('./tracing.bootstrap.js');
